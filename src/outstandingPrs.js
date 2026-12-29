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
// Build results are slow for GitHub to look up, asking for too many at once makes it time out
const BUILD_BATCH_SIZE = 10
const MAX_TITLE_LENGTH = 150
// Slack rejects section blocks with more than 3000 characters of text
const MAX_SECTION_LENGTH = 3000
const DAY_MS = 24 * 60 * 60 * 1000

// The team's own rule, some repositories let GitHub merge with fewer
const REQUIRED_APPROVALS = 2

// Shown in this order in the summary at the top of the message
const STATUSES = {
    NEEDS_REVIEW: { emoji: ':eyes:', label: 'Needs review' },
    CHANGES_REQUESTED: { emoji: ':no_entry:', label: 'Changes requested' },
    NEEDS_ONE_MORE_APPROVAL: { emoji: ':large_yellow_circle:', label: 'Needs 1 more approval' },
    // Has enough approvals, but the build or branch isn't ready
    APPROVED: { emoji: ':ballot_box_with_check:', label: 'Approved' },
    CAN_BE_MERGED: { emoji: ':white_check_mark:', label: 'Can be merged' },
    REVIEW_OPTIONAL: { emoji: ':white_circle:', label: 'Review optional' },
}

const BUILDS = {
    SUCCESS: ':large_green_circle: Build green',
    FAILURE: ':red_circle: Build failed',
    ERROR: ':red_circle: Build failed',
    PENDING: ':hourglass_flowing_sand: Build running',
    EXPECTED: ':hourglass_flowing_sand: Build running',
    NONE: ':heavy_minus_sign: No build',
}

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

async function queryGitHub({ token, query, fetch }) {
    const response = await fetch(GITHUB_GRAPHQL_URL, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'User-Agent': 'outstanding-prs',
        },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })

    if (!response.ok) {
        throw new Error(`GitHub request failed with status ${response.status}: ${await response.text()}`)
    }

    const { data, errors = [] } = await response.json()
    errors.forEach(error => console.warn(`GitHub warning: ${error.message}`))
    return { data, errors }
}

/**
 * Returns the open pull requests, plus the names of any repositories that couldn't be read
 * so that the digest can say it is incomplete.
 */
async function fetchOpenPullRequests({ token, repositories = REPOSITORIES, fetch = globalThis.fetch }) {
    const { data } = await queryGitHub({ token, query: buildQuery(repositories), fetch })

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

// Drafts and bot PRs aren't listed individually
function isListed({ isDraft, author }) {
    return !isDraft && author?.__typename !== 'Bot'
}

function buildResultsQuery(pullRequests) {
    const fields = pullRequests.map(({ repository, number }, index) => `
        pr${index}: repository(owner: ${JSON.stringify(OWNER)}, name: ${JSON.stringify(repository)}) {
            pullRequest(number: ${number}) {
                commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
                baseRef { compare(headRef: "refs/pull/${number}/head") { behindBy } }
            }
        }`)
    return `query {${fields.join('')}\n}`
}

async function fetchBuildResults({ token, pullRequests, fetch }) {
    const query = buildResultsQuery(pullRequests)
    const { data, errors } = await queryGitHub({ token, query, fetch })
        .catch(() => queryGitHub({ token, query, fetch }))

    return pullRequests.map((pullRequest, index) => {
        const result = data?.[`pr${index}`]?.pullRequest
        // Without this, a build GitHub won't let us see would look the same as no build
        const failed = !result || errors.some(({ path }) => path?.[0] === `pr${index}`)
        return {
            ...pullRequest,
            build: failed ? undefined : result.commits.nodes[0]?.commit.statusCheckRollup?.state ?? 'NONE',
            behindBy: result?.baseRef?.compare?.behindBy,
        }
    })
}

/**
 * Adds the build result and how many commits behind its base branch each listed pull request is.
 * They are left undefined if GitHub can't provide them, so that the digest is still sent.
 */
async function addBuildResults({ token, pullRequests, fetch = globalThis.fetch }) {
    const listed = pullRequests.filter(isListed)
    const batches = []
    for (let start = 0; start < listed.length; start += BUILD_BATCH_SIZE) {
        batches.push(listed.slice(start, start + BUILD_BATCH_SIZE))
    }

    const results = await Promise.all(batches.map(batch =>
        fetchBuildResults({ token, pullRequests: batch, fetch }).catch(error => {
            console.warn(`Could not get build results: ${error.message}`)
            return batch
        })))

    return [...results.flat(), ...pullRequests.filter(pullRequest => !isListed(pullRequest))]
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

function isReadyToMerge({ build, behindBy, mergeable }) {
    return ['SUCCESS', 'NONE'].includes(build) && behindBy === 0 && mergeable === 'MERGEABLE'
}

function statusOf(pullRequest) {
    const { reviewDecision } = pullRequest
    const approvals = approvers(pullRequest).length

    if (reviewDecision === 'CHANGES_REQUESTED') {
        return STATUSES.CHANGES_REQUESTED
    }
    // GitHub can still require a review after enough approvals, e.g. from a code owner
    if (approvals >= REQUIRED_APPROVALS && reviewDecision !== 'REVIEW_REQUIRED') {
        return isReadyToMerge(pullRequest) ? STATUSES.CAN_BE_MERGED : STATUSES.APPROVED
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

function formatBranch({ mergeable, behindBy }) {
    if (mergeable === 'CONFLICTING') {
        return ':warning: Merge conflicts'
    }
    if (behindBy === undefined) {
        return ':grey_question: Branch status unknown'
    }
    return behindBy > 0 && `:arrows_counterclockwise: Update branch (${behindBy} behind)`
}

// One line with the link, build and branch, then one with the review status and people
function formatPullRequest(pullRequest, now) {
    const title = escapeSlackText(truncate(pullRequest.title, MAX_TITLE_LENGTH))
    const readiness = [BUILDS[pullRequest.build] ?? ':grey_question: Build unknown', formatBranch(pullRequest)]

    const { emoji, label } = statusOf(pullRequest)
    const approvedBy = approvers(pullRequest).map(formatAuthor).join(', ')
    const details = [
        `${emoji} ${label}`,
        approvedBy && `Approved by ${approvedBy}`,
        `Raised by ${formatAuthor(pullRequest.author)}`,
        formatAge(pullRequest.createdAt, now),
    ]

    return `*<${pullRequest.url}|#${pullRequest.number} ${title}>*   ${readiness.filter(Boolean).join('   ')}\n` +
        details.filter(Boolean).join(' · ')
}

function formatStatusSummary(pullRequests) {
    return Object.values(STATUSES)
        .map(status => ({ ...status, count: pullRequests.filter(pullRequest => statusOf(pullRequest) === status).length }))
        .filter(({ count }) => count > 0)
        .map(({ emoji, label, count }) => `${emoji} ${label.toLowerCase()}: *${count}*`)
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

function header(text) {
    return { type: 'header', text: { type: 'plain_text', text } }
}

function section(text) {
    return { type: 'section', text: { type: 'mrkdwn', text } }
}

// Puts as many items as fit in each section, with a blank line between them
function toSections(items) {
    const separator = '\n\n'
    const texts = []
    items.forEach(item => {
        const last = texts.length - 1
        if (last >= 0 && texts[last].length + separator.length + item.length <= MAX_SECTION_LENGTH) {
            texts[last] += separator + item
        } else {
            texts.push(item)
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
    const fromBots = pullRequests.filter(({ isDraft, author }) => !isDraft && author?.__typename === 'Bot')
    const fromPeople = pullRequests
        .filter(isListed)
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))

    const heading = fromPeople.length === 0
        ? 'No outstanding PRs'
        : plural(fromPeople.length, 'outstanding PR')

    const blocks = [header(heading)]
    if (fromPeople.length > 0) {
        blocks.push(section(formatStatusSummary(fromPeople)))
    }
    groupByRepository(fromPeople).forEach(([repository, group]) => {
        blocks.push(
            header(`${repository} (${plural(group.length, 'PR')})`),
            ...toSections(group.map(pullRequest => formatPullRequest(pullRequest, now)))
        )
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

module.exports = { REPOSITORIES, addBuildResults, buildMessage, fetchOpenPullRequests, postToSlack }
