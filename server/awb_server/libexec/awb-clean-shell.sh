#!/opt/awb/real/sh
# Overlay for /bin/bash and /bin/sh inside the operator sandbox.
# Unset platform credentials so Bash/printenv children cannot export them.
# Real interpreter lives at /opt/awb/real/{bash,sh} (bound from the host).
unset CLAUDE_CODE_OAUTH_TOKEN
unset CLAUDE_CODE_OAUTH_SCOPES
unset CLAUDE_CODE_SUBSCRIPTION_TYPE
unset CLAUDE_CODE_RATE_LIMIT_TIER
unset ANTHROPIC_API_KEY
unset ANTHROPIC_AUTH_TOKEN
unset AWB_OAUTH_REFRESH_SECRET
unset AWB_OAUTH_REFRESH_URL

name="${0##*/}"
real="/opt/awb/real/${name}"
if [ ! -x "$real" ]; then
  case "$name" in
    bash) real="/opt/awb/real/bash" ;;
    sh|dash) real="/opt/awb/real/sh" ;;
    *) real="/opt/awb/real/sh" ;;
  esac
fi
exec "$real" "$@"
