#!/bin/bash
# Runs php-fpm and nginx side by side. When either one exits, the other is stopped and the container
# exits with an error, so Docker's restart policy brings both back. docker stop (SIGTERM) stops both cleanly.
nginx -t -q || exit 1
php-fpm -F &
nginx -g 'daemon off;' &
stopping=0
trap 'stopping=1; kill -TERM $(jobs -p) 2>/dev/null' TERM INT QUIT
wait -n
code=$?
kill -TERM $(jobs -p) 2>/dev/null
wait
if [ "$stopping" = 1 ]; then exit 0; fi
echo "chess-start: php-fpm or nginx exited ($code), stopping" >&2
exit 1
