// Posts the team's outstanding pull requests to Slack. Prints the message without posting
// unless --post is given. Has no npm dependencies, so it runs without `npm install`.
const { addBuildResults, blockText, buildMessages, fetchOpenPullRequests, postToSlack } = require('./src/outstandingPrs')

async function main() {
    const token = process.env.GITHUB_TOKEN
    const webhookUrl = process.env.SLACK_OUTSTANDING_PR_WEBHOOK_URL
    const shouldPost = process.argv.includes('--post')

    if (!token) {
        throw new Error('GITHUB_TOKEN is not set')
    }
    if (shouldPost && !webhookUrl) {
        throw new Error('SLACK_OUTSTANDING_PR_WEBHOOK_URL is not set')
    }

    const { pullRequests, unreadable } = await fetchOpenPullRequests({ token })
    const messages = buildMessages({ pullRequests: await addBuildResults({ token, pullRequests }), unreadable })

    if (shouldPost) {
        // One at a time, so that they appear in order
        for (const message of messages) {
            await postToSlack({ webhookUrl, message })
            console.log(`Posted to Slack: ${message.text}`)
        }
        return
    }

    messages.forEach(({ blocks }, index) => {
        console.log(`--- Message ${index + 1} of ${messages.length} ---\n`)
        blocks.map(blockText).filter(Boolean).forEach(text => console.log(`${text}\n`))
    })
    console.log('Dry run, nothing was posted. Add --post to send this to Slack.')
}

main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
})
