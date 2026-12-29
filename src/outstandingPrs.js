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
// Slack rejects messages with more than 50 blocks. It doesn't say whether the blocks inside a
// container count, so assume they do, as it says they do for layout blocks.
const MAX_BLOCKS = 50
// The most that fit in a message with its heading, summary and repository name, at 2 blocks each
const MAX_PULL_REQUESTS_PER_GROUP = Math.floor((MAX_BLOCKS - 3) / 2)
const DAY_MS = 24 * 60 * 60 * 1000

// The team's own rule, some repositories let GitHub merge with fewer
const REQUIRED_APPROVALS = 2

// Shown in this order in the summary at the top of the message
const STATUSES = {
    NEEDS_REVIEW: { emoji: 'eyes', label: 'Needs review' },
    CHANGES_REQUESTED: { emoji: 'no_entry', label: 'Changes requested' },
    NEEDS_ONE_MORE_APPROVAL: { emoji: 'large_yellow_circle', label: 'Needs 1 more approval' },
    // Has enough approvals, but the build or branch isn't ready
    APPROVED: { emoji: 'ballot_box_with_check', label: 'Approved' },
    CAN_BE_MERGED: { emoji: 'white_check_mark', label: 'Can be merged' },
    REVIEW_OPTIONAL: { emoji: 'white_circle', label: 'Review optional' },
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

function formatDetails(pullRequest, now) {
    const approvedBy = approvers(pullRequest).map(formatAuthor).join(', ')
    const details = [
        BUILDS[pullRequest.build] ?? ':grey_question: Build unknown',
        formatBranch(pullRequest),
        approvedBy && `Approved by ${approvedBy}`,
        `Raised by ${formatAuthor(pullRequest.author)}`,
        formatAge(pullRequest.createdAt, now),
    ]

    return details.filter(Boolean).join(' · ')
}

function formatStatusSummary(pullRequests) {
    return Object.values(STATUSES)
        .map(status => ({ ...status, count: pullRequests.filter(pullRequest => statusOf(pullRequest) === status).length }))
        .filter(({ count }) => count > 0)
        .map(({ emoji, label, count }) => `:${emoji}: ${label.toLowerCase()}: *${count}*`)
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

// A box titled with the review status and link, containing the build, branch and people.
// Text in a rich text title is shown as it is, so it doesn't need escaping.
function pullRequestBox(pullRequest, now) {
    const { url, number, title } = pullRequest
    const { emoji, label } = statusOf(pullRequest)
    const elements = [
        { type: 'emoji', name: emoji },
        { type: 'text', text: ' ' },
        { type: 'link', url, text: `#${number} ${truncate(title, MAX_TITLE_LENGTH)}`, style: { bold: true } },
        { type: 'text', text: ` - ${label}` },
    ]
    return {
        type: 'container',
        width: 'full',
        rich_text_title: { type: 'rich_text', elements: [{ type: 'rich_text_section', elements }] },
        child_blocks: [section(formatDetails(pullRequest, now))],
    }
}

// Returns groups of blocks that each start with the repository's name. There is only more than
// one group when the repository has too many pull requests for a single message.
function repositoryGroups(repository, pullRequests, now) {
    const groups = []
    for (let start = 0; start < pullRequests.length; start += MAX_PULL_REQUESTS_PER_GROUP) {
        groups.push([
            header(`${repository} (${plural(pullRequests.length, 'PR')}${start > 0 ? ', continued' : ''})`),
            ...pullRequests.slice(start, start + MAX_PULL_REQUESTS_PER_GROUP)
                .map(pullRequest => pullRequestBox(pullRequest, now)),
        ])
    }
    return groups
}

function countBlocks(blocks) {
    return blocks.reduce((count, { child_blocks: children = [] }) => count + 1 + children.length, 0)
}

// Puts as many groups as fit in each message, without splitting a group
function toMessages(groups, heading) {
    const messages = [[]]
    groups.forEach(group => {
        if (countBlocks([...messages.at(-1), ...group]) > MAX_BLOCKS) {
            messages.push([])
        }
        messages.at(-1).push(...group)
    })
    return messages.map((blocks, index) => ({
        text: index === 0 ? heading : `${heading} (continued)`,
        blocks,
        unfurl_links: false,
        unfurl_media: false,
    }))
}

// Returns the text of a block, used to print messages. Dividers have none.
function blockText({ text, rich_text_title: title, child_blocks: children = [] }) {
    if (!title) {
        return text?.text
    }
    const formats = {
        emoji: ({ name }) => `:${name}:`,
        link: ({ url, text }) => `<${url}|${text}>`,
        text: ({ text }) => text,
    }
    const titleText = title.elements[0].elements.map(element => formats[element.type](element)).join('')
    return [titleText, ...children.map(blockText)].join('\n')
}

function formatBotSummary(pullRequests) {
    const perRepository = groupByRepository(pullRequests)
        .map(([repository, { length }]) => `${repositoryLink(repository)} ${length}`)

    const bots = [...new Set(pullRequests.map(({ author }) => author.login))].sort()

    return `:robot_face: *Plus ${plural(pullRequests.length, 'automated PR')}* raised by ${bots.join(', ')}, not counted above\n` +
        perRepository.join(', ')
}

/**
 * Builds the Slack messages: non-draft PRs raised by people, grouped by repository with the oldest
 * first, then a count of bot PRs. There is more than one message when they don't all fit.
 */
function buildMessages({ pullRequests, unreadable = [] }, now = Date.now()) {
    const fromBots = pullRequests.filter(({ isDraft, author }) => !isDraft && author?.__typename === 'Bot')
    const fromPeople = pullRequests
        .filter(isListed)
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))

    const heading = fromPeople.length === 0
        ? 'No outstanding PRs'
        : plural(fromPeople.length, 'outstanding PR')

    const groups = [[header(heading)]]
    if (fromPeople.length > 0) {
        groups[0].push(section(formatStatusSummary(fromPeople)))
    }
    groupByRepository(fromPeople).forEach(([repository, raised]) =>
        groups.push(...repositoryGroups(repository, raised, now)))
    if (fromBots.length > 0) {
        groups.push([{ type: 'divider' }, section(formatBotSummary(fromBots))])
    }
    if (unreadable.length > 0) {
        groups.push([section(`:warning: Couldn't read: ${unreadable.join(', ')}`)])
    }

    return toMessages(groups, heading)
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

module.exports = { REPOSITORIES, addBuildResults, blockText, buildMessages, fetchOpenPullRequests, postToSlack }
