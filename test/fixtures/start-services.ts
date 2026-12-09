// Starts the services as a separate "backend" for test/services.test.ts: prints one JSON line when ready (or an error),
// then waits; SIGTERM stops the services and exits.
import { startServices } from '../../src/backend/services';
import { pgBinDir, valkeyBin } from '../../src/backend/paths';

const [dataDir, socketDir] = process.argv.slice(2);
try {
	const s = await startServices({ dataDir, socketDir, pgBin: pgBinDir(), valkeyBin: valkeyBin(), pgUser: 'tester', pgDatabase: 'app', log: () => {} });
	console.log(JSON.stringify({ pid: process.pid, owner: s.owner, pgSocketDir: s.pgSocketDir, redisSocket: s.redisSocket }));
	s.lost.then(reason => console.log(JSON.stringify({ lost: reason })));
	process.on('SIGTERM', async () => {
		await s.stop();
		process.exit(0);
	});
	setInterval(() => {}, 1 << 30);
} catch (error) {
	console.log(JSON.stringify({ error: (error as Error).message }));
	process.exit(1);
}
