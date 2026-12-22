# KiCanvas "Sign in with GitHub"

KiCanvas can show private GitHub repositories when the viewer page is
configured with a GitHub App. Each person signs in with their own GitHub
account. KiCanvas then reads repos with a short-lived, **read-only** token
limited to:

- repos that person can access, **and**
- repos the App is installed on.

Everything runs in the browser except one step. GitHub's token endpoint
needs the App's client secret and refuses browser requests. The small Lambda
here does that step:

```
browser ──► github.com/login/oauth/authorize (client ID, state, PKCE)
        ◄── redirect back with ?code
        ──► Lambda POST /token  {code, code_verifier, redirect_uri}
              └─► github.com/login/oauth/access_token (+ client secret)
        ◄── {access_token (8 h), refresh_token (6 months)}
        ──► api.github.com with Authorization: Bearer …
```

Every 8 hours, before the token expires, KiCanvas calls `POST /refresh`.

## Where the secrets live

- **Bitwarden Secrets Manager**, project `kicanvas-github-app`, holds the
  only copy of the GitHub App credentials:
    - `KICANVAS_GITHUB_CLIENT_ID`
    - `KICANVAS_GITHUB_CLIENT_SECRET`
- **The Lambda** is a Bitwarden consumer. Its machine account
  `kicanvas-github-app-lambda` can read that project. The machine account's
  access token is the one thing stored in AWS, as the SSM SecureString
  `/kicanvas/github-auth/bws-token` in us-west-2.
- **At runtime**, on cold start and every 15 minutes, the Lambda runs the
  bundled `bws` (pinned 2.1.0, sha256-verified by `deploy.sh`) to read the
  project. If GitHub reports the client secret is wrong, the Lambda reloads
  it from Bitwarden straight away.
- **Rotating the client secret:** generate a new one in the GitHub App, put
  it in Bitwarden, then delete the old one in the GitHub App. No redeploy
  is needed.

The client ID and the Lambda URL are public. They go in
`docs/overrides/standalone.html`.

## One-time setup

### 1. GitHub App (Nine-Fives org owner)

Go to **Organization settings → Developer settings → GitHub Apps → New
GitHub App**:

- **Name:** `Nine Fives KiCanvas`. **Homepage:** `https://kicanvas.ninefives.com/`.
- **Callback URLs:** `https://kicanvas.ninefives.com/` and
  `http://localhost:8001/` (for local development).
- **Expire user authorization tokens:** on. **Request user authorization
  (OAuth) during installation:** off. **Device flow:** off.
- **Webhook:** uncheck **Active**.
- **Repository permissions:** **Contents: Read-only**. Metadata becomes
  read-only automatically. Leave everything else at **No access**.
- **Where can this GitHub App be installed:** only on this account.

Then:

1. Choose **Install App** and install it on Nine-Fives, selecting only
   `ninefives_hwdesigns`. Add other repos later as needed.
2. On the App's page, note the **Client ID** and choose **Generate a new
   client secret**.

### 2. Bitwarden (follow the `bitwarden-secrets` skill)

1. Create project `kicanvas-github-app` with two secrets:
    - `KICANVAS_GITHUB_CLIENT_ID`
    - `KICANVAS_GITHUB_CLIENT_SECRET`

    Paste the values in the web app.

2. Create machine account `kicanvas-github-app-lambda` with **Can read** on
   that project. Create an access token for it and copy it.

### 3. Deploy (AWS, us-west-2)

```sh
cd deploy/github-auth
./deploy.sh set-bws-token          # paste the machine-account token at the hidden prompt
BWS_PROJECT_ID=<kicanvas-github-app project id> ./deploy.sh deploy
```

The stack output `AuthUrl` is the Lambda Function URL. The CDK environment
needs to be bootstrapped once per account and region
(`npx cdk bootstrap aws://<account>/us-west-2`).

The function reserves 5 concurrent executions to cap cost. If the account's
concurrency limit is too low for that, deploy with
`npx cdk deploy -c reservedConcurrency=0 -c bwsProjectId=…`.

### 4. Point KiCanvas at it

In `docs/overrides/standalone.html`:

```html
<kc-kicanvas-shell
    id="kicanvas"
    github-client-id="Iv23…"
    github-auth-url="https://….lambda-url.us-west-2.on.aws/"></kc-kicanvas-shell>
```

Add `boards-repo="https://github.com/<owner>/<repo>/tree/HEAD/<directory>"`
to list that directory's KiCad projects on the home page. The list is read
from GitHub with the signed-in person's own token, so it's never part of the
public page.

With either `github-` attribute missing, the sign-in UI is hidden and KiCanvas works
exactly as upstream.

## Checks

- `npm test` runs the handler tests with no AWS or network access.
- After deploying:
    ```sh
    URL=<AuthUrl without trailing slash>
    curl -s -X POST $URL/token -d '{}'                                  # 403 forbidden_origin
    curl -s -X POST $URL/token -H 'Origin: https://kicanvas.ninefives.com' \
         -H 'Content-Type: application/json' -d '{"code":"bogus"}'     # 400 bad_verification_code
    ```
    The second call proves the Lambda can read Bitwarden and reach GitHub.
- Logs are in CloudWatch, in the stack's log group (one-month retention).
  They never contain tokens, codes or request bodies.
