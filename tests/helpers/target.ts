export async function withLocalTarget(run: (origin: string) => Promise<void>): Promise<void> {
  const server = Bun.serve({ port: 0, fetch: () => new Response("EZ-Buddy target") });
  try {
    await run(`http://127.0.0.1:${server.port}`);
  } finally {
    server.stop(true);
  }
}
