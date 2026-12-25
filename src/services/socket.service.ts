import { Server, Socket } from 'socket.io';
import { userForToken } from '../middleware/auth.middleware';
import { roleHasPermission, Role } from '../auth/rbac';
import { readCookie, SESSION_COOKIE } from '../auth/session-cookie';

/**
 * Live updates to a shop's own screens.
 *
 * A shop's room carries its sales as they happen, customer names and phone
 * numbers included, so joining one needs the same proof the API asks for: a
 * current session, standing in THAT shop, with leave to see sales. It used to
 * need only the shop's id, which is public on its online storefront.
 *
 * Connecting without a session is still allowed, because the page connects
 * before anybody signs in. It simply hears nothing.
 */
class SocketService {
    private io: Server;
    private static instance: SocketService | undefined;

    constructor(io: Server, private originAllowed: (origin: string) => boolean = () => true) {
        this.io = io;
        SocketService.instance = this;
        this.initialize();
    }

    /** Undefined outside the API process (scripts, tests). */
    public static getInstance(): SocketService | undefined {
        return SocketService.instance;
    }

    /** The signed-in user behind this connection, checked afresh each time. */
    private async userOf(socket: Socket) {
        const sent = socket.handshake.auth?.token;
        if (typeof sent === 'string' && sent) return userForToken(sent);
        // A cookie travels with a connection opened by any page, so it only
        // counts when the page is one of ours.
        const origin = socket.handshake.headers.origin;
        if (origin && !this.originAllowed(origin)) return null;
        const cookie = readCookie(socket.request as any, SESSION_COOKIE);
        return cookie ? userForToken(cookie) : null;
    }

    private initialize() {
        this.io.on('connection', (socket: Socket) => {
            socket.on('join_store', async (storeId: unknown, reply?: unknown) => {
                let ok = false;
                try {
                    const user = await this.userOf(socket);
                    ok = !!user && typeof storeId === 'string'
                        && user.current_store_id === storeId
                        && !!user.is_verified
                        && roleHasPermission(user.role as Role, 'sales:read');
                    if (ok) await socket.join([`store_${storeId}`, `user_${user!.id}`]);
                } catch (e: any) {
                    ok = false;
                    console.error('[socket] join_store failed:', e?.message);
                }
                if (typeof reply === 'function') reply({ ok });
            });

            socket.on('leave_store', (storeId: unknown) => {
                if (typeof storeId === 'string') socket.leave(`store_${storeId}`);
            });
        });
    }

    public emitToStore(storeId: string, event: string, data: any) {
        this.io.to(`store_${storeId}`).emit(event, data);
    }

    /** Their access changed: whatever they were listening to, they must ask again. */
    public dropUser(userId: string) {
        this.io.in(`user_${userId}`).disconnectSockets(true);
    }
}

export default SocketService;
