#!/opt/awb/real/sh
# Overlay for /usr/bin/env. Strip platform credentials from the inherited env
# before env walks PATH / prints variables.
unset CLAUDE_CODE_OAUTH_TOKEN
unset CLAUDE_CODE_OAUTH_SCOPES
unset CLAUDE_CODE_SUBSCRIPTION_TYPE
unset CLAUDE_CODE_RATE_LIMIT_TIER
unset ANTHROPIC_API_KEY
unset ANTHROPIC_AUTH_TOKEN
unset AWB_OAUTH_REFRESH_SECRET
unset AWB_OAUTH_REFRESH_URL
exec /opt/awb/real/env "$@"
