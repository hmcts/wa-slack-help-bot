const OWNER = 'hmcts'

// Repositories included in the digest. Keep this to public repositories: the workflow's
// built-in token can't read private ones, and its logs are public.
const REPOSITORIES = [
    'wa-case-event-handler',
    'wa-chart',
    'wa-kube-environment',
    'wa-message-cron-service',
    'wa-performance',
    'wa-reporting-frontend',
    'wa-shared-infrastructure',
    'wa-slack-help-bot',
    'wa-standalone-task-bpmn',
    'wa-task-batch-service',
    'wa-task-configuration-template',
    'wa-task-history-loader',
    'wa-task-management-api',
    'wa-task-monitor',
    'wa-workflow-api',
]

// Always shown after the other repositories, in this order
const REPOSITORIES_SHOWN_LAST = [
    'wa-task-configuration-template',
    'wa-slack-help-bot',
    'wa-kube-environment',
]

const GITHUB_GRAPHQL_URL = 'https://api.github.com/graphql'
const REQUEST_TIMEOUT_MS = 30000
const MAX_TITLE_LENGTH = 150
// Slack rejects section blocks with more than 3000 characters of text
const MAX_SECTION_LENGTH = 3000
const DAY_MS = 24 * 60 * 60 * 1000

// The team's own rule, some repositories let GitHub merge with fewer
const REQUIRED_APPROVALS = 2

// Shown in this order in the summary at the top of the message
const STATUSES = {
    NEEDS_REVIEW: { emoji: ':eyes:', label: 'needs review' },
    CHANGES_REQUESTED: { emoji: ':no_entry:', label: 'changes requested' },
    NEEDS_ONE_MORE_APPROVAL: { emoji: ':large_yellow_circle:', label: 'needs 1 more approval' },
    HAS_CONFLICTS: { emoji: ':warning:', label: 'approved, but has merge conflicts' },
    CAN_BE_MERGED: { emoji: ':white_check_mark:', label: 'can be merged' },
    REVIEW_OPTIONAL: { emoji: ':white_circle:', label: 'review optional' },
}

// Lines up the details with the title, past the emoji
const DETAILS_INDENT = ' '.repeat(9)

function buildQuery(repositories) {
    const fields = repositories.map((name, index) => `
        repo${index}: repository(owner: ${JSON.stringify(OWNER)}, name: ${JSON.stringify(name)}) {
            pullRequests(states: OPEN, first: 100, orderBy: {field: CREATED_AT, direction: ASC}) {
                totalCount
                nodes {
                    number title url isDraft createdAt reviewDecision mergeable
                    author { login __typename ... on User { name } }
                    reviews(last: 50, states: [APPROVED, CHANGES_REQUESTED, DISMISSED]) {
                        nodes { state author { login __typename ... on User { name } } }
                    }
                }
            }
        }`)
    return `query {${fields.join('')}\n}`
}

/**
 * Returns the open pull requests, plus the names of any repositories that couldn't be read
 * so that the digest can say it is incomplete.
 */
async function fetchOpenPullRequests({ token, repositories = REPOSITORIES, fetch = globalThis.fetch }) {
    const response = await fetch(GITHUB_GRAPHQL_URL, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'User-Agent': 'outstanding-prs',
        },
        body: JSON.stringify({ query: buildQuery(repositories) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })

    if (!response.ok) {
        throw new Error(`GitHub request failed with status ${response.status}: ${await response.text()}`)
    }

    const { data, errors = [] } = await response.json()
    errors.forEach(error => console.warn(`GitHub warning: ${error.message}`))

    const pullRequests = []
    const unreadable = []

    repositories.forEach((repository, index) => {
        const connection = data?.[`repo${index}`]?.pullRequests
        if (!connection) {
            unreadable.push(repository)
            return
        }
        if (connection.totalCount > connection.nodes.length) {
            console.warn(`${repository} has ${connection.totalCount} open PRs, only the oldest ${connection.nodes.length} are included`)
        }
        connection.nodes.forEach(node => pullRequests.push({ ...node, repository }))
    })

    if (unreadable.length === repositories.length) {
        throw new Error('GitHub returned no data for any repository')
    }

    return { pullRequests, unreadable }
}

// Stops PR titles being read as Slack links or mentions, e.g. <!channel>
function escapeSlackText(text) {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function truncate(text, maxLength) {
    return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text
}

function plural(count, noun) {
    return `${count} ${noun}${count === 1 ? '' : 's'}`
}

function formatAge(createdAt, now) {
    const days = Math.floor((now - Date.parse(createdAt)) / DAY_MS)
    return days < 1 ? 'opened today' : `${plural(days, 'day')} old`
}

// Returns the people whose latest verdict is an approval. Reviews are in the order they were given.
function approvers({ reviews }) {
    const latest = new Map()
    reviews.nodes
        .filter(({ author }) => author && author.__typename !== 'Bot')
        .forEach(review => latest.set(review.author.login, review))
    return [...latest.values()].filter(({ state }) => state === 'APPROVED').map(({ author }) => author)
}

function statusOf(pullRequest) {
    const { reviewDecision, mergeable } = pullRequest
    const approvals = approvers(pullRequest).length

    if (reviewDecision === 'CHANGES_REQUESTED') {
        return STATUSES.CHANGES_REQUESTED
    }
    // GitHub can still require a review after enough approvals, e.g. from a code owner
    if (approvals >= REQUIRED_APPROVALS && reviewDecision !== 'REVIEW_REQUIRED') {
        return mergeable === 'CONFLICTING' ? STATUSES.HAS_CONFLICTS : STATUSES.CAN_BE_MERGED
    }
    if (approvals === REQUIRED_APPROVALS - 1) {
        return STATUSES.NEEDS_ONE_MORE_APPROVAL
    }
    // GitHub returns no decision when the repository doesn't require reviews
    return reviewDecision ? STATUSES.NEEDS_REVIEW : STATUSES.REVIEW_OPTIONAL
}

function formatAuthor(author) {
    // GitHub returns no author when the account has been deleted, and not everyone sets a name
    return escapeSlackText(author?.name || author?.login || 'unknown author')
}

function formatPullRequest(pullRequest, now) {
    const title = escapeSlackText(truncate(pullRequest.title, MAX_TITLE_LENGTH))
    const { emoji, label } = statusOf(pullRequest)
    const details = [
        `#${pullRequest.number}`,
        `Raised by *${formatAuthor(pullRequest.author)}*`,
        formatAge(pullRequest.createdAt, now),
        label,
    ]

    const lines = [`${emoji} <${pullRequest.url}|${title}>`, `${DETAILS_INDENT}${details.join(' · ')}`]

    const approvedBy = approvers(pullRequest).map(author => `*${formatAuthor(author)}*`)
    if (approvedBy.length > 0) {
        lines.push(`${DETAILS_INDENT}Approved by ${approvedBy.join(', ')}`)
    }
    return lines.join('\n')
}

function formatStatusSummary(pullRequests) {
    return Object.values(STATUSES)
        .map(status => ({ ...status, count: pullRequests.filter(pullRequest => statusOf(pullRequest) === status).length }))
        .filter(({ count }) => count > 0)
        .map(({ emoji, label, count }) => `${emoji} ${label}: *${count}*`)
        .join('   ')
}

function repositoryLink(repository) {
    return `<https://github.com/${OWNER}/${repository}/pulls|${repository}>`
}

// Returns [repository, pullRequests] pairs, those with the most pull requests first apart from
// the repositories that are always shown last
function groupByRepository(pullRequests) {
    const groups = new Map()
    pullRequests.forEach(pullRequest => {
        const { repository } = pullRequest
        groups.set(repository, [...(groups.get(repository) ?? []), pullRequest])
    })
    // -1 for repositories that aren't in the list, which puts them first
    const lastPosition = repository => REPOSITORIES_SHOWN_LAST.indexOf(repository)

    return [...groups].sort(([nameA, a], [nameB, b]) =>
        lastPosition(nameA) - lastPosition(nameB) || b.length - a.length || nameA.localeCompare(nameB))
}

function section(text) {
    return { type: 'section', text: { type: 'mrkdwn', text } }
}

function toSections(lines) {
    const texts = []
    lines.forEach(line => {
        const last = texts.length - 1
        if (last >= 0 && texts[last].length + 1 + line.length <= MAX_SECTION_LENGTH) {
            texts[last] += `\n${line}`
        } else {
            texts.push(line)
        }
    })
    return texts.map(section)
}

function formatBotSummary(pullRequests) {
    const perRepository = groupByRepository(pullRequests)
        .map(([repository, { length }]) => `${repositoryLink(repository)} ${length}`)

    const bots = [...new Set(pullRequests.map(({ author }) => author.login))].sort()

    return `:robot_face: *Plus ${plural(pullRequests.length, 'automated PR')}* raised by ${bots.join(', ')}, not counted above\n` +
        perRepository.join(', ')
}

/**
 * Builds the Slack message: non-draft PRs raised by people, grouped by repository with the oldest
 * first, then a count of bot PRs.
 */
function buildMessage({ pullRequests, unreadable = [] }, now = Date.now()) {
    const ready = pullRequests.filter(({ isDraft }) => !isDraft)
    const fromBots = ready.filter(({ author }) => author?.__typename === 'Bot')
    const fromPeople = ready
        .filter(({ author }) => author?.__typename !== 'Bot')
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))

    const heading = fromPeople.length === 0
        ? 'No outstanding PRs'
        : plural(fromPeople.length, 'outstanding PR')

    const blocks = [{ type: 'header', text: { type: 'plain_text', text: heading } }]
    if (fromPeople.length > 0) {
        blocks.push(section(formatStatusSummary(fromPeople)))
    }
    groupByRepository(fromPeople).forEach(([repository, group]) => {
        blocks.push({ type: 'divider' }, ...toSections([
            `*${repositoryLink(repository)}*  (${plural(group.length, 'PR')})`,
            ...group.map(pullRequest => formatPullRequest(pullRequest, now)),
        ]))
    })
    if (fromBots.length > 0) {
        blocks.push({ type: 'divider' }, section(formatBotSummary(fromBots)))
    }
    if (unreadable.length > 0) {
        blocks.push(section(`:warning: Couldn't read: ${unreadable.join(', ')}`))
    }

    return { text: heading, blocks, unfurl_links: false, unfurl_media: false }
}

async function postToSlack({ webhookUrl, message, fetch = globalThis.fetch }) {
    const response = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })

    if (!response.ok) {
        throw new Error(`Slack rejected the message with status ${response.status}: ${await response.text()}`)
    }
}

module.exports = { REPOSITORIES, buildMessage, fetchOpenPullRequests, postToSlack }
