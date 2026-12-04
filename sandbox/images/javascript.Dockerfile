FROM node:22-bookworm-slim

RUN groupadd --gid 10000 runner && useradd --uid 10000 --gid 10000 --create-home runner

WORKDIR /work
