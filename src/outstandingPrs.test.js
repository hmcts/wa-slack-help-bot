const { addBuildResults, blockText, buildMessages, fetchOpenPullRequests, postToSlack } = require('./outstandingPrs')

const NOW = Date.parse('2026-12-29T09:00:00Z')

const pullRequest = (overrides = {}) => ({
    number: 1,
    title: 'RWA-1 Fix a thing',
    url: 'https://github.com/hmcts/wa-workflow-api/pull/1',
    isDraft: false,
    createdAt: '2026-12-26T09:00:00Z',
    reviewDecision: 'REVIEW_REQUIRED',
    mergeable: 'MERGEABLE',
    reviews: { nodes: [] },
    author: { login: 'a-developer', __typename: 'User', name: 'Ada Developer' },
    repository: 'wa-workflow-api',
    build: 'SUCCESS',
    behindBy: 0,
    ...overrides,
})

const bot = { login: 'renovate', __typename: 'Bot' }

const person = name => ({ login: name.toLowerCase(), __typename: 'User', name })
const reviewedBy = (...reviews) => ({ nodes: reviews.map(([state, author]) => ({ state, author })) })

const build = (pullRequests, unreadable) => buildMessages({ pullRequests, unreadable }, NOW)
const textOf = messages => messages.flatMap(({ blocks }) => blocks).map(blockText).filter(Boolean).join('\n')

const respondWith = (body, { ok = true, status = 200 } = {}) => jest.fn().mockResolvedValue({
    ok,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
})

describe('buildMessages', () => {
    it('describes a pull request', () => {
        expect(textOf(build([pullRequest()]))).toBe(
            '1 outstanding PR\n' +
            ':eyes: needs review: *1*\n' +
            'wa-workflow-api (1 PR)\n' +
            ':eyes: <https://github.com/hmcts/wa-workflow-api/pull/1|#1 RWA-1 Fix a thing> - Needs review\n' +
            ':large_green_circle: Build green · Raised by Ada Developer · 3 days old'
        )
    })

    it.each([
        ['2026-12-29T08:00:00Z', 'opened today'],
        ['2026-12-28T09:00:00Z', '1 day old'],
        ['2026-12-28T08:00:00Z', '1 day old'],
        ['2026-12-19T09:00:00Z', '10 days old'],
    ])('shows the age of a pull request created at %s as "%s"', (createdAt, expected) => {
        expect(textOf(build([pullRequest({ createdAt })]))).toMatch(new RegExp(` · ${expected}$`))
    })

    it('groups pull requests by repository, with the most outstanding first', () => {
        const text = textOf(build([
            pullRequest({ title: 'monitor', repository: 'wa-task-monitor', createdAt: '2026-01-01T09:00:00Z' }),
            pullRequest({ title: 'workflow one' }),
            pullRequest({ title: 'chart', repository: 'wa-chart' }),
            pullRequest({ title: 'workflow two' }),
        ]))
        const order = ['wa-workflow-api (2 PRs)', 'workflow one', 'workflow two',
            'wa-chart (1 PR)', '#1 chart>', 'wa-task-monitor (1 PR)', '#1 monitor>'].map(part => text.indexOf(part))

        expect(order).not.toContain(-1)
        expect(order).toEqual([...order].sort((a, b) => a - b))
    })

    it('summarises how many pull requests have each review status', () => {
        const text = textOf(build([
            pullRequest({ reviewDecision: 'APPROVED', reviews: reviewedBy(['APPROVED', person('Bo')], ['APPROVED', person('Cy')]) }),
            pullRequest(),
            pullRequest({ reviewDecision: 'APPROVED', reviews: reviewedBy(['APPROVED', person('Bo')]) }),
            pullRequest({ reviewDecision: null }),
            pullRequest({ reviewDecision: 'CHANGES_REQUESTED' }),
            pullRequest(),
        ]))
        expect(text).toContain(
            ':eyes: needs review: *2*   :no_entry: changes requested: *1*   :large_yellow_circle: needs 1 more approval: *1*   ' +
            ':white_check_mark: can be merged: *1*   :white_circle: review optional: *1*')
    })

    const bo = ['APPROVED', person('Bo')]
    const cy = ['APPROVED', person('Cy')]

    it.each([
        ['no approvals', 'REVIEW_REQUIRED', [], 'Needs review', ''],
        ['one approval', 'APPROVED', [bo], 'Needs 1 more approval', 'Approved by Bo · '],
        ['one approval GitHub does not accept', 'REVIEW_REQUIRED', [bo], 'Needs 1 more approval', 'Approved by Bo · '],
        ['two approvals', 'APPROVED', [bo, cy], 'Can be merged', 'Approved by Bo, Cy · '],
        ['two approvals where reviews are optional', null, [bo, cy], 'Can be merged', 'Approved by Bo, Cy · '],
        ['two approvals but still missing a required one', 'REVIEW_REQUIRED', [bo, cy], 'Needs review', 'Approved by Bo, Cy · '],
        ['two approvals from the same person', 'APPROVED', [bo, bo], 'Needs 1 more approval', 'Approved by Bo · '],
        ['an approval from a bot', 'APPROVED', [bo, ['APPROVED', bot]], 'Needs 1 more approval', 'Approved by Bo · '],
        ['an approval that was dismissed', 'REVIEW_REQUIRED', [bo, ['DISMISSED', person('Cy')]], 'Needs 1 more approval', 'Approved by Bo · '],
        ['changes requested after an approval', 'CHANGES_REQUESTED', [bo, cy, ['CHANGES_REQUESTED', person('Cy')]], 'Changes requested', 'Approved by Bo · '],
        ['approval after changes were requested', 'APPROVED', [['CHANGES_REQUESTED', person('Cy')], bo, cy], 'Can be merged', 'Approved by Cy, Bo · '],
    ])('shows the status and approvers with %s', (_, reviewDecision, reviews, status, approvedBy) => {
        const text = textOf(build([pullRequest({ reviewDecision, reviews: reviewedBy(...reviews) })]))
        expect(text).toMatch(new RegExp(`\\n:\\w+: <.*> - ${status}\\n`))
        expect(text).toContain(`Build green · ${approvedBy}Raised by `)
    })

    it('shows merge conflicts instead of how far behind the branch is', () => {
        expect(textOf(build([pullRequest({ mergeable: 'CONFLICTING', behindBy: 3 })])))
            .toContain('\n:large_green_circle: Build green · :warning: Merge conflicts · Raised by ')
    })

    it.each([
        ['SUCCESS', ':large_green_circle: Build green'],
        ['FAILURE', ':red_circle: Build failed'],
        ['ERROR', ':red_circle: Build failed'],
        ['PENDING', ':hourglass_flowing_sand: Build running'],
        ['NONE', ':heavy_minus_sign: No build'],
        [undefined, ':grey_question: Build unknown'],
    ])('shows a %s build', (result, expected) => {
        expect(textOf(build([pullRequest({ build: result })]))).toContain(`\n${expected} · Raised by `)
    })

    it.each([
        [0, ''],
        [1, ' · :arrows_counterclockwise: Update branch (1 behind)'],
        [12, ' · :arrows_counterclockwise: Update branch (12 behind)'],
        [undefined, ' · :grey_question: Branch status unknown'],
    ])('shows whether a branch that is %s commits behind needs updating', (behindBy, expected) => {
        expect(textOf(build([pullRequest({ behindBy })]))).toContain(`Build green${expected} · Raised by `)
    })

    it.each([
        ['nothing is in the way', {}, 'Can be merged'],
        ['there is no build', { build: 'NONE' }, 'Can be merged'],
        ['the build failed', { build: 'FAILURE' }, 'Approved'],
        ['the build is running', { build: 'PENDING' }, 'Approved'],
        ['the build is unknown', { build: undefined }, 'Approved'],
        ['the branch needs updating', { behindBy: 1 }, 'Approved'],
        ['the branch status is unknown', { behindBy: undefined }, 'Approved'],
        ['it has conflicts', { mergeable: 'CONFLICTING' }, 'Approved'],
    ])('only says a fully approved pull request can be merged when it is ready: %s', (_, overrides, expected) => {
        const text = textOf(build([pullRequest({ reviewDecision: 'APPROVED', reviews: reviewedBy(bo, cy), ...overrides })]))
        expect(text).toMatch(new RegExp(`\\n:\\w+: <.*> - ${expected}\\n.* · Approved by Bo, Cy · `))
    })

    it.each([
        ['their username when they have no name', { login: 'a-developer', __typename: 'User', name: null }, 'a-developer'],
        ['a placeholder when the account was deleted', null, 'unknown author'],
        ['an escaped name', { login: 'a-developer', __typename: 'User', name: '<!here>' }, '&lt;!here&gt;'],
    ])('shows who raised a pull request as %s', (_, author, expected) => {
        expect(textOf(build([pullRequest({ author })]))).toContain(` · Raised by ${expected} · `)
    })

    it('lists the oldest pull requests first within a repository', () => {
        const text = textOf(build([
            pullRequest({ title: 'newer', createdAt: '2026-12-28T09:00:00Z' }),
            pullRequest({ title: 'older', createdAt: '2026-12-01T09:00:00Z' }),
        ]))
        expect(text.indexOf('older')).toBeLessThan(text.indexOf('newer'))
    })

    it('leaves out drafts', () => {
        const messages = build([
            pullRequest({ title: 'draft', isDraft: true }),
            pullRequest({ title: 'bot draft', isDraft: true, author: bot }),
        ])
        expect(textOf(messages)).toBe('No outstanding PRs')
    })

    it('shows some repositories last however many pull requests they have', () => {
        const text = textOf(build([
            pullRequest({ repository: 'wa-kube-environment' }),
            pullRequest({ repository: 'wa-kube-environment' }),
            pullRequest({ repository: 'wa-slack-help-bot' }),
            pullRequest({ repository: 'wa-task-configuration-template' }),
            pullRequest({ repository: 'wa-workflow-api' }),
        ]))
        expect([...text.matchAll(/^([\w-]+) \(\d+ PRs?\)$/gm)].map(([, repository]) => repository)).toEqual([
            'wa-workflow-api', 'wa-task-configuration-template', 'wa-slack-help-bot', 'wa-kube-environment',
        ])
    })

    it('counts bot pull requests per repository instead of listing them', () => {
        const text = textOf(build([
            pullRequest({ title: 'bump a', author: bot, repository: 'wa-task-monitor' }),
            pullRequest({ title: 'bump b', author: bot }),
            pullRequest({ title: 'bump c', author: bot }),
        ]))
        expect(text).toMatch(/^No outstanding PRs\n/)
        expect(text).toContain('*Plus 3 automated PRs* raised by renovate, not counted above\n<https://github.com/hmcts/wa-workflow-api/pulls|wa-workflow-api> 2, ' +
            '<https://github.com/hmcts/wa-task-monitor/pulls|wa-task-monitor> 1')
        expect(text).not.toContain('bump')
    })

    it('puts each pull request in its own box, with a title that cannot mention people or break links', () => {
        const [{ blocks }] = build([pullRequest({ title: '<!channel> a > b & c' }), pullRequest({ number: 2 })])
        const boxes = blocks.filter(({ type }) => type === 'container')

        expect(boxes).toHaveLength(2)
        // Slack doesn't look for mentions or links in rich text elements
        expect(boxes[0].rich_text_title.elements[0].elements).toEqual([
            { type: 'emoji', name: 'eyes' },
            { type: 'text', text: ' ' },
            {
                type: 'link',
                url: 'https://github.com/hmcts/wa-workflow-api/pull/1',
                text: '#1 <!channel> a > b & c',
                style: { bold: true },
            },
            { type: 'text', text: ' - Needs review' },
        ])
    })

    const manyPullRequests = (count, repositoryCount) => Array.from({ length: count }, (_, index) =>
        pullRequest({ number: index + 1, repository: `wa-repo-${index % repositoryCount}` }))
    const blockCount = ({ blocks }) => blocks.reduce((count, block) => count + 1 + (block.child_blocks ?? []).length, 0)

    it.each([1, 3, 15, 100])('splits 100 pull requests across %s repositories into messages Slack accepts', repositoryCount => {
        const messages = build(manyPullRequests(100, repositoryCount))

        messages.forEach(message => {
            expect(blockCount(message)).toBeLessThanOrEqual(50)
            expect(message.blocks[0].type).toBe('header')
            expect(message.blocks.at(-1).type).toBe('container')
        })
        const numbers = [...textOf(messages).matchAll(/\|#(\d+) /g)].map(([, number]) => Number(number))
        expect(numbers.sort((a, b) => a - b)).toEqual(Array.from({ length: 100 }, (_, index) => index + 1))
    })

    it('says when a message or repository carries on from the one before', () => {
        const messages = build(manyPullRequests(24, 1))
        expect(messages.map(({ text }) => text)).toEqual(['24 outstanding PRs', '24 outstanding PRs (continued)'])
        expect(blockText(messages[1].blocks[0])).toBe('wa-repo-0 (24 PRs, continued)')
    })

    it('sends one message when everything fits', () => {
        expect(build(manyPullRequests(23, 1))).toHaveLength(1)
    })

    it('says which repositories could not be read', () => {
        expect(textOf(build([], ['wa-secret']))).toContain("Couldn't read: wa-secret")
    })
})

describe('fetchOpenPullRequests', () => {
    beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}))
    afterEach(() => jest.restoreAllMocks())

    it('returns pull requests with their repository and reports unreadable repositories', async () => {
        const { repository, ...node } = pullRequest()
        const fetch = respondWith({
            data: { repo0: { pullRequests: { totalCount: 1, nodes: [node] } }, repo1: null },
            errors: [{ message: 'Could not resolve to a Repository' }],
        })

        const result = await fetchOpenPullRequests({ token: 'token', repositories: [repository, 'wa-secret'], fetch })

        expect(result).toEqual({ pullRequests: [pullRequest()], unreadable: ['wa-secret'] })
        const query = JSON.parse(fetch.mock.calls[0][1].body).query
        expect(query).toContain('repo0: repository(owner: "hmcts", name: "wa-workflow-api")')
        expect(query).toContain('repo1: repository(owner: "hmcts", name: "wa-secret")')
    })

    it('fails when GitHub rejects the request', async () => {
        const fetch = respondWith({ message: 'Bad credentials' }, { ok: false, status: 401 })
        await expect(fetchOpenPullRequests({ token: 'token', fetch })).rejects.toThrow('status 401')
    })

    it('fails instead of reporting no pull requests when nothing could be read', async () => {
        const fetch = respondWith({ data: null, errors: [{ message: 'Something went wrong' }] })
        await expect(fetchOpenPullRequests({ token: 'token', fetch })).rejects.toThrow('no data for any repository')
    })
})

describe('addBuildResults', () => {
    beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}))
    afterEach(() => jest.restoreAllMocks())

    const listed = (number, overrides) => pullRequest({ number, build: undefined, behindBy: undefined, ...overrides })
    const result = (state, behindBy) => ({ pullRequest: {
        commits: { nodes: [{ commit: { statusCheckRollup: state && { state } } }] },
        baseRef: { compare: { behindBy } },
    } })
    const summarise = pullRequests => pullRequests.map(({ number, build, behindBy }) => [number, build, behindBy])

    it('adds the build result and how far behind each pull request is', async () => {
        const fetch = respondWith({ data: { pr0: result('FAILURE', 4), pr1: result(null, 0) } })
        const pullRequests = await addBuildResults({ token: 'token', pullRequests: [listed(7), listed(8)], fetch })

        expect(summarise(pullRequests)).toEqual([[7, 'FAILURE', 4], [8, 'NONE', 0]])
        const { query } = JSON.parse(fetch.mock.calls[0][1].body)
        expect(query).toContain('pr0: repository(owner: "hmcts", name: "wa-workflow-api")')
        expect(query).toContain('pullRequest(number: 7)')
        expect(query).toContain('compare(headRef: "refs/pull/7/head")')
    })

    it('does not look up drafts or bot pull requests, but keeps them', async () => {
        const fetch = respondWith({ data: {} })
        const pullRequests = [listed(1, { isDraft: true }), listed(2, { author: bot })]

        expect(await addBuildResults({ token: 'token', pullRequests, fetch })).toEqual(pullRequests)
        expect(fetch).not.toHaveBeenCalled()
    })

    it('does not report a build it is not allowed to see as no build', async () => {
        const fetch = respondWith({
            data: { pr0: result(null, 2), pr1: result('SUCCESS', 0) },
            errors: [{ message: 'Resource not accessible by integration', path: ['pr0', 'pullRequest', 'commits'] }],
        })
        const pullRequests = await addBuildResults({ token: 'token', pullRequests: [listed(1), listed(2)], fetch })
        expect(summarise(pullRequests)).toEqual([[1, undefined, 2], [2, 'SUCCESS', 0]])
    })

    it('asks in batches and still returns every pull request when one keeps failing', async () => {
        const fetch = jest.fn(async (url, { body }) => {
            const numbers = [...JSON.parse(body).query.matchAll(/pullRequest\(number: (\d+)\)/g)].map(match => Number(match[1]))
            if (numbers.includes(1)) return { ok: false, status: 502, text: async () => 'Bad gateway' }
            return { ok: true, json: async () => ({ data: Object.fromEntries(numbers.map((_, index) => [`pr${index}`, result('SUCCESS', 0)])) }) }
        })
        const pullRequests = await addBuildResults({
            token: 'token', pullRequests: Array.from({ length: 12 }, (_, index) => listed(index + 1)), fetch,
        })

        expect(pullRequests.map(({ number }) => number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
        expect(pullRequests.map(({ build }) => build)).toEqual([...Array(10).fill(undefined), 'SUCCESS', 'SUCCESS'])
        expect(fetch).toHaveBeenCalledTimes(3)
    })
})

describe('postToSlack', () => {
    const webhookUrl = 'https://slack.invalid/webhook'

    it('posts the message to the webhook', async () => {
        const fetch = respondWith('ok')
        await postToSlack({ webhookUrl, message: { text: 'hello' }, fetch })
        expect(fetch).toHaveBeenCalledWith(webhookUrl, expect.objectContaining({
            method: 'POST',
            body: '{"text":"hello"}',
        }))
    })

    it('fails with the reason when Slack rejects the message', async () => {
        const fetch = respondWith('invalid_blocks', { ok: false, status: 400 })
        await expect(postToSlack({ webhookUrl, message: {}, fetch })).rejects.toThrow('status 400: "invalid_blocks"')
    })
})
