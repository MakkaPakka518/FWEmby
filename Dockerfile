FROM node:22-alpine
WORKDIR /app
COPY . .
ENV FWEMBY_PORT=8096 FWEMBY_HOST=0.0.0.0 FWEMBY_DATA=/app/data
EXPOSE 8096
ENTRYPOINT ["/app/docker-entrypoint.sh"]
