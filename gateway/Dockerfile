FROM node:22-alpine
WORKDIR /app
COPY gateway/package.json gateway/package-lock.json ./gateway/
RUN cd gateway && npm ci --omit=dev
COPY lib ./lib
COPY gateway/server.mjs gateway/proxy-location.mjs ./gateway/
COPY gateway/web ./gateway/web
WORKDIR /app/gateway
EXPOSE 8080
CMD ["node", "server.mjs"]
