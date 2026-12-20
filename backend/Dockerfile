FROM node:20-slim

WORKDIR /app

# Install backend dependencies
COPY backend/package*.json ./backend/
RUN cd backend && npm ci --omit=dev

# Copy backend source and zero-build PWA frontend
COPY backend/src ./backend/src
COPY frontend ./frontend

WORKDIR /app/backend
ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080
CMD ["node", "src/index.js"]
