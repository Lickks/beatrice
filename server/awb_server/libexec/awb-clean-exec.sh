#!/opt/awb/real/sh
# Generic overlay: strip platform credentials, then exec the real binary
# whose basename matches $0 (bound under /opt/awb/real/).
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
    python|python3) real="/opt/awb/real/python3" ;;
    *)
      echo "awb-clean-exec: missing real binary for $name" >&2
      exit 127
      ;;
  esac
fi
exec "$real" "$@"
