#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
archive=$(mktemp)
trap 'rm -f "$archive"' EXIT
(
    cd ../../docs
    find . -type f -name '*.md' -print0 | COPYFILE_DISABLE=1 tar -czf "$archive" --null -T -
)

bucket=prairielearn-course-agent-docs
case "$1" in
    local)
        pnpm exec wrangler r2 object put "$bucket/docs.tar.gz" --file "$archive" --local --persist-to .wrangler/local
        ;;
    staging | production)
        aws s3api put-object --bucket "$bucket-$1" --key docs.tar.gz --body "$archive" \
            --region auto --endpoint-url "https://${CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com"
        ;;
    *) exit 1 ;;
esac
