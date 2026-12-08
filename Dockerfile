# One image: the server, the built UI, and the docker CLI with the compose plugin.
FROM node:24-alpine AS build
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY server/package.json server/
COPY web/package.json web/
RUN pnpm install --frozen-lockfile
COPY server server
COPY web web
RUN pnpm --filter dockgui-web build
RUN pnpm --filter dockgui-server deploy --prod /out

FROM node:24-alpine
# Pinned to major version 29: `docker stack deploy` without a `version:` key was checked against it (docs/design.md).
COPY --from=docker:29-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker:29-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=build /out /app/server
COPY --from=build /src/web/dist /app/web/dist
# The settings file with nothing set, which DockGUI puts into the data folder at its first start.
COPY dockgui.yml /app/dockgui.yml
ENV NODE_ENV=production
# The pipeline passes the version it gives this build; a build by hand is "dev". Shown in the UI.
ARG VERSION=dev
ENV DOCKGUI_VERSION=$VERSION
EXPOSE 5080
# Node runs the TypeScript sources directly; there is no server build step.
ENTRYPOINT ["node", "/app/server/src/main.ts"]
CMD ["serve"]
