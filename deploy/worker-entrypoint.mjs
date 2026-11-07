const stop = () => process.exit(0);

process.once("SIGTERM", stop);
process.once("SIGINT", stop);

setInterval(() => {}, 60_000);
