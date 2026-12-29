# Task Management Slack help bot 

Last Reviewed: 15 May 2025

Listens for new posts in the Task Management Slack channel and raises a coresponding request in RWA Jira space.

## Creating the Slack App 
<details>
  <summary>Steps</summary>

1. Create a new app in your workspace.

<img src="images/step1.png" width=50% height=50% />

2. Head to socket mode and enable it. You will then be asked to create a new token (call it **jira-integration**) This will only have **connections:write** in the scope. Select **Generate**. Copy the generated token as this will be required for the slack-help-bot configuration.

<img src="images/step2.png" width=50% height=50% />

3. Head to **Event subscriptions** and enable it. 

<img src="images/step3.png" width=50% height=50% />

4. Expand the **Subscribe to bot events** tab, add the following settings and save changes.

<img src="images/step4.png" width=50% height=50% />

5. Expand the **Subscribe to events on behalf of users** tab, add the following settings and save changes.

<img src="images/step5.png" width=50% height=50% />

6. Head to **Interactivity and shortcuts** and create a **Global** shortcut with the following settings and save changes. 

<img src="images/step6.png" width=50% height=50% />

7. Head to **Oauth and Permissions** and install the app to your workspace. Allow the app the default permissions. Copy the generated **Bot User OAuth Access Token** as this will be required for the slack-help-bot configuration. 

<img src="images/step7.png" width=50% height=50% />

8. Invite the app in the channel where you would like it to be used in Slack. Make a note of the **channel ID** as this will later be required in the slack-help-bot configuration. You can get the channel ID by right clicking, 'copy link', and then it will be the bit after archives in the url, e.g. `C01APTJAM7D`.

</details>

## Getting Started with the Bot

### Prerequisites

Running the application requires the following tools to be installed in your environment:

  * [Node.js](https://nodejs.org/) v24.0.0 or later
  * [npm](https://www.npmjs.com/)
  * [Docker](https://www.docker.com)

You need to create a Slack App as detailed in the steps above. For development purposes, this will have to be created in a new Slack workspace.
You will also need the JIRA details. For development purposes, these values can be found in the "env.template.txt" file for the HMCTS Jira SBOX Project.

Set the relevant environment variables defined in [env.template.txt](env.template.txt) based on above steps.

## Running the application

We use 'Socket mode' so no need to proxy Slack's requests. 

### Running on Kubernetes

The application can be deployed on Kubernetes using the [HMCTS nodejs chart](https://github.com/hmcts/chart-nodejs). To avoid exposing sensitive data from the configuration above you can add them as secrets from an Azure Key Vault. See the chart documentation for further info. 

### Running locally

All configuration requirements listed above can be found in the "env.template.txt" file.

Rename "env.template.txt" to ".env" which is gitignored and safe for secrets.

Source into your shell with:

 ```bash
$ set -o allexport; source .env; set +o allexport
 ```

Install dependencies by executing the following command:

 ```bash
$ npm install
 ```
Run:

```bash
$ node app.js
```

#### Running locally with Docker

There is no need to source your configuration. The ".env" file will be mounted as a volume.  

Create docker image:

```bash
  docker-compose build
```

Run the application by executing the following command:

```bash
  docker-compose up
```

This will start the frontend container exposing the application's port
(set to `3000` in this template app).

In order to test if the application is up, you can visit https://localhost:3000/health in your browser.
You should get a very basic health page (no styles, etc.).

## Outstanding PRs digest

[outstanding-prs.js](outstanding-prs.js) posts the team's open pull requests to Slack. It runs separately from the help bot, using the [Outstanding PRs](.github/workflows/outstanding-prs.yml) workflow, at about 9am UK time on weekdays.

PRs are grouped by repository, oldest first, each in its own box titled with its review status and link. Inside the box it shows whether the build passed, whether the branch needs updating, and who approved and raised the PR. A PR is only shown as ready to merge once two people have approved it, its build hasn't failed and its branch is up to date. Drafts are left out, and PRs raised by bots such as Renovate are counted separately at the end. The repositories it covers, and the ones always shown last, are listed in [src/outstandingPrs.js](src/outstandingPrs.js). Slack limits the size of a message, so the digest is split into several messages when there are a lot of PRs.

### Slack setup

1. In your Slack app, head to **Incoming Webhooks** and enable it.
2. Select **Add New Webhook to Workspace** and choose the channel. A webhook can only post to the channel it was created for, so create a second one if you want to test in a different channel.
3. Add the webhook URL for the real channel as a repository secret called `SLACK_OUTSTANDING_PR_WEBHOOK_URL`. Treat the URL as a password.

### Running locally

You need the [GitHub CLI](https://cli.github.com/) to be logged in. There is no need to run `npm install`.

Print the message without posting it:

```bash
GITHUB_TOKEN=$(gh auth token) node outstanding-prs.js
```

To post it, set `SLACK_OUTSTANDING_PR_WEBHOOK_URL` in your ".env" file, source it as described in [Running locally](#running-locally), and add `--post`:

```bash
GITHUB_TOKEN=$(gh auth token) node outstanding-prs.js --post
```
