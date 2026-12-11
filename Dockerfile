FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY scripts ./scripts
COPY migrations ./migrations
COPY public ./public
USER node
EXPOSE 3000
# Apply any new migrations, then start
CMD ["sh", "-c", "node scripts/migrate.js && node src/server.js"]
