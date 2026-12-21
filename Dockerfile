FROM node:22-alpine
WORKDIR /app
COPY *.ts package.json ./
ENV PORT=3000
EXPOSE 3000
CMD ["node", "main.ts"]
