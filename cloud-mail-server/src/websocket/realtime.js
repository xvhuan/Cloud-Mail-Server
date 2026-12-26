import { WebSocket, WebSocketServer } from 'ws';
import { getWsUser, canWatchAllEmail } from './auth';

export function attachRealtime(server, env) {
	const sockets = new WebSocketServer({ noServer: true, maxPayload: 8192 });
	server.on('upgrade', (request, socket, head) => {
		const url = new URL(request.url, 'http://localhost');
		if (url.pathname !== '/realtime') return socket.destroy();
		sockets.handleUpgrade(request, socket, head, client => {
			client.on('error', () => client.terminate());
			const all = url.searchParams.get('scope') === 'all-email';
			let token;
			const deadline = setTimeout(() => client.close(4401), 8000);
			client.once('close', () => clearTimeout(deadline));
			let checking = false;
			const authorize = async () => {
				if (checking) return;
				checking = true;
				try {
					const origin = request.headers.origin;
					if (origin && new URL(origin).host !== request.headers.host) return client.close(4401);
					const user = await getWsUser(env, token);
					if (!user?.userId || (all && !await canWatchAllEmail(env, user))) return client.close(4401);
					clearTimeout(deadline);
					client.scope = all ? 'all-email' : user.userId;
					client.send('pong');
				} catch {
					client.close(1011);
				} finally {
					checking = false;
				}
			};
			client.on('message', data => {
				if (!token) {
					try {
						token = JSON.parse(data.toString()).token;
					} catch {
						return client.close(4401);
					}
					if (typeof token !== 'string' || !token) return client.close(4401);
				} else if (data.toString() !== 'ping') {
					return client.close(4401);
				}
				void authorize();
			});
		});
	});
	env.notifyMail = ({ emailId, accountId, userId }) => {
		const payload = JSON.stringify({ type: 'new_message', emailId, accountId, userId });
		for (const client of sockets.clients) {
			if (client.readyState === WebSocket.OPEN && (client.scope === 'all-email' || (userId && client.scope === userId))) {
				client.send(payload);
			}
		}
	};
	return sockets;
}
