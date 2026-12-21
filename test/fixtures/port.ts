// Wolny port na 127.0.0.1 dla testów, które podnoszą workera albo udawany serwer. Port na sztywno kolidował
// z innymi programami na stacji (np. panel build-lock na 47997), a test czekał 30 s na workera, który nie wstał.
export function freePort(): number {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const p = s.port;
  s.stop(true);
  return p;
}
