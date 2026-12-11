FROM php:8.6.0-fpm

# nginx serves the files and passes api/*.php to php-fpm (docker/start.sh runs both).
RUN apt-get update \
 && apt-get install -y --no-install-recommends nginx \
 && rm -rf /var/lib/apt/lists/* /etc/nginx/sites-enabled/default \
 && mv "$PHP_INI_DIR/php.ini-production" "$PHP_INI_DIR/php.ini" \
 && echo 'expose_php = Off' > "$PHP_INI_DIR/conf.d/zz-chess.ini" \
 && mkdir -p /data && chown www-data:www-data /data

# PHP 8.6 images no longer bundle mbstring.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libonig-dev \
 && docker-php-ext-install mbstring \
 && rm -rf /var/lib/apt/lists/*

COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY docker/isolation.conf /etc/nginx/snippets/isolation.conf
COPY docker/php-fpm.conf /usr/local/etc/php-fpm.d/zzz-chess.conf
COPY --chmod=755 docker/start.sh /usr/local/bin/chess-start

COPY --chown=www-data:www-data index.html admin.html /var/www/html/
COPY --chown=www-data:www-data css /var/www/html/css
COPY --chown=www-data:www-data js /var/www/html/js
COPY --chown=www-data:www-data img /var/www/html/img
COPY --chown=www-data:www-data vendor /var/www/html/vendor
COPY --chown=www-data:www-data api /var/www/html/api
COPY --chown=www-data:www-data version.json /var/www/html/version.json

ENV DATA_DIR=/data
VOLUME /data
EXPOSE 80
STOPSIGNAL SIGTERM
CMD ["chess-start"]
HEALTHCHECK --interval=30s --timeout=3s CMD curl -fsS http://127.0.0.1/api/auth.php?a=me >/dev/null || exit 1
