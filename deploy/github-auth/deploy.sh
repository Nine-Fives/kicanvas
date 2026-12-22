#!/usr/bin/env bash
# Deploy the KiCanvas "Sign in with GitHub" token exchange Lambda.
#
#   ./deploy.sh set-bws-token   store the Lambda's Bitwarden machine-account
#                               token in SSM (prompts silently)
#   ./deploy.sh deploy [args]   fetch the pinned bws binary and cdk deploy
#   ./deploy.sh diff [args]     fetch bws and cdk diff (args go to cdk)
#
# Environment:
#   BWS_PROJECT_ID   Bitwarden project "kicanvas-github-app" (an ID, not a
#                    secret). Required for deploy/diff.
#   AWS_REGION       default us-west-2
#   AWS_PROFILE      as usual for the AWS CLI / CDK
#
# The GitHub App's client ID and secret are never handled here: the Lambda
# reads them from Bitwarden at runtime. See README.md.

set -euo pipefail
cd "$(dirname "$0")"

BWS_VERSION=2.1.0
BWS_ZIP="bws-aarch64-unknown-linux-musl-${BWS_VERSION}.zip"
BWS_ZIP_SHA256=eb0f1ae61d1c3b74244d2841233276e05c77e8be4da197ed90fc6248387005e1
BWS_TOKEN_PARAM=/kicanvas/github-auth/bws-token

export AWS_REGION="${AWS_REGION:-us-west-2}"
export CDK_DEFAULT_REGION="$AWS_REGION"

# Temp paths to remove on exit, whatever the exit path. A global list,
# because an EXIT trap runs after function locals are gone.
CLEANUP=()
cleanup() {
    local path
    for path in ${CLEANUP[@]+"${CLEANUP[@]}"}; do
        rm -rf -- "$path"
    done
}
trap cleanup EXIT

die() {
    echo "error: $*" >&2
    exit 1
}

require_cmd() {
    for c in "$@"; do
        command -v "$c" >/dev/null || die "$c is required"
    done
}

# Download the static linux/arm64 bws for the Lambda and check its sha256.
fetch_bws() {
    local stamp=lambda/.bws-version
    if [[ -x lambda/bws && "$(cat "$stamp" 2>/dev/null)" == "$BWS_ZIP_SHA256" ]]; then
        return
    fi
    require_cmd curl unzip sha256sum
    echo "Fetching bws ${BWS_VERSION} (aarch64 musl)" >&2
    local tmp
    tmp="$(mktemp -d)"
    CLEANUP+=("$tmp")
    curl -fsSL -o "$tmp/bws.zip" \
        "https://github.com/bitwarden/sdk-sm/releases/download/bws-v${BWS_VERSION}/${BWS_ZIP}" ||
        die "bws download failed"
    if [[ "$(sha256sum "$tmp/bws.zip" | cut -d' ' -f1)" != "$BWS_ZIP_SHA256" ]]; then
        die "bws zip does NOT match the pinned sha256, not using it"
    fi
    unzip -q -o "$tmp/bws.zip" bws -d "$tmp" || die "bws unzip failed"
    install -m 0755 "$tmp/bws" lambda/bws
    printf '%s' "$BWS_ZIP_SHA256" >"$stamp"
    rm -rf -- "$tmp"
}

cmd_set_bws_token() {
    require_cmd aws
    local token tmp
    echo "Paste the access token for Bitwarden machine account" >&2
    echo "kicanvas-github-app-lambda (input is hidden), then Enter:" >&2
    read -rs token
    echo >&2
    [[ -n "$token" ]] || die "no token entered"

    # Hand the value to the AWS CLI through a tmpfs file so it never appears
    # in argv or on persistent disk.
    local dir="${XDG_RUNTIME_DIR:-/dev/shm}"
    tmp="$(umask 077 && mktemp -p "$dir")"
    CLEANUP+=("$tmp")
    printf '%s' "$token" >"$tmp"
    unset token

    aws ssm put-parameter \
        --name "$BWS_TOKEN_PARAM" \
        --type SecureString \
        --overwrite \
        --description "bws access token for KiCanvas GitHub sign-in Lambda (Bitwarden machine account kicanvas-github-app-lambda)" \
        --value "file://$tmp" >/dev/null || {
        rm -f -- "$tmp"
        die "storing the token in SSM failed"
    }
    rm -f -- "$tmp"
    echo "Stored in SSM ${BWS_TOKEN_PARAM} (${AWS_REGION})." >&2
    echo "Running Lambdas pick it up on their next cold start." >&2
}

cdk_cmd() {
    [[ -n "${BWS_PROJECT_ID:-}" ]] || die "set BWS_PROJECT_ID to the kicanvas-github-app Bitwarden project ID"
    require_cmd npm npx aws
    aws ssm get-parameter --name "$BWS_TOKEN_PARAM" --query Parameter.Name --output text >/dev/null 2>&1 ||
        die "SSM ${BWS_TOKEN_PARAM} not found in ${AWS_REGION}: run ./deploy.sh set-bws-token first"
    fetch_bws
    [[ -d node_modules ]] || npm ci
    npx cdk "$@" -c "bwsProjectId=${BWS_PROJECT_ID}"
}

case "${1:-}" in
set-bws-token) cmd_set_bws_token ;;
deploy | diff)
    # Extra arguments go to cdk, e.g. --require-approval never.
    cmd="$1"
    shift
    cdk_cmd "$cmd" "$@"
    ;;
*)
    sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
