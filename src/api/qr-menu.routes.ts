/**
 * QR ordering, the customer's side. PUBLIC — no login, by design.
 *
 * The person holding the phone is a customer at a table, not a user of the
 * system, so there is nothing to sign in to. Two things stand in for a session:
 *
 *   - the code token in the path, which says which venue and which table and is
 *     random enough that it cannot be guessed from the car park;
 *   - the member token in `X-Member-Token`, issued by /join and checked against
 *     THIS venue, so a token from one bar cannot read a member at another.
 *
 * Mounted under /order, so a table tent reads
 * `https://www.salepilot.space/order/<token>` — short enough to print small and
 * to be typed by hand when a camera will not focus.
 */
import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import {
    getPublicMenu, joinFromCode, getMemberSelf, placeOrder, getOrderStatus, cancelOwnOrder,
    claimOrder, bookRoomFromCode, listOwnBookings,
} from '../controllers/qr-menu.controller';

const router = express.Router();

/**
 * Sign-ups are the one thing worth limiting here, because each one writes a
 * customer record. Deliberately generous: every table in the venue shares one
 * wifi address, so a tight per-IP limit would lock out the fifth table of the
 * evening rather than an abuser.
 *
 * Reading the menu and polling an order are NOT limited beyond the global API
 * ceiling, for the same reason.
 */
const joinLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: 60,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { message: 'Too many sign-ups from this connection. Try again in a few minutes.' },
});

/**
 * Writes a guest can make (orders, cancellations, room bookings) ring the
 * venue's till, so an unlimited stream of them would bury real orders. Keyed
 * on connection AND code: a venue's shared wifi spreads across its tables,
 * while one abuser hammering one code is capped.
 */
const guestWriteLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: 40,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => `${ipKeyGenerator(req.ip || '')}|${req.params.token || ''}`,
    message: { message: 'Too many orders from this table. Please ask a member of staff.' },
});

/**
 * @openapi
 * /order/{token}:
 *   get:
 *     tags: [QR Ordering (public)]
 *     summary: The venue, the table, the menu and the offers behind a scanned code
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Menu and venue details; member details when a member token is sent }
 *       404: { description: Unknown or retired code }
 *       503: { description: The venue is closed or not taking table orders }
 */
router.get('/:token', getPublicMenu);

/**
 * @openapi
 * /order/{token}/join:
 *   post:
 *     tags: [QR Ordering (public)]
 *     summary: Become a member of this venue
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, phone]
 *             properties:
 *               name: { type: string }
 *               phone: { type: string }
 *               birthMonth: { type: integer, minimum: 1, maximum: 12 }
 *               birthDay: { type: integer, minimum: 1, maximum: 31 }
 *               optIn: { type: boolean, description: Agrees to hear about offers }
 *     responses:
 *       200: { description: Recognised an existing customer and issued a token }
 *       201: { description: New member }
 */
router.post('/:token/join', joinLimiter, joinFromCode);

/**
 * @openapi
 * /order/{token}/me:
 *   get:
 *     tags: [QR Ordering (public)]
 *     summary: This member's points, offers and recent orders
 *     parameters:
 *       - in: header
 *         name: X-Member-Token
 *         required: true
 *         schema: { type: string }
 */
router.get('/:token/me', getMemberSelf);

/**
 * @openapi
 * /order/{token}/orders:
 *   post:
 *     tags: [QR Ordering (public)]
 *     summary: Send an order to the till
 *     description: >
 *       Prices are read from the catalog server-side; the phone sends product
 *       ids and quantities only. The order moves no stock and takes no money —
 *       the sale that settles the table's bill does both.
 *     parameters:
 *       - in: header
 *         name: X-Member-Token
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       201: { description: Order sent }
 *       401: { description: Not a member yet }
 *       429: { description: Too many orders already waiting }
 */
router.post('/:token/orders', guestWriteLimiter, placeOrder);

/**
 * @openapi
 * /order/{token}/orders/{id}:
 *   get:
 *     tags: [QR Ordering (public)]
 *     summary: Has the till taken it yet?
 */
router.get('/:token/orders/:id', getOrderStatus);

/**
 * @openapi
 * /order/{token}/orders/{id}/cancel:
 *   post:
 *     tags: [QR Ordering (public)]
 *     summary: Pull an order back, while it is still waiting
 *     responses:
 *       409: { description: Already accepted — the kitchen may have started }
 */
router.post('/:token/orders/:id/cancel', guestWriteLimiter, cancelOwnOrder);

/**
 * @openapi
 * /order/{token}/orders/{id}/claim:
 *   post:
 *     tags: [QR Ordering (public)]
 *     summary: Put your name on the order you have just sent, and collect its points
 *     description: >
 *       Optional, and asked only after the order has gone. Proof is the
 *       `orderToken` the order was created with, not membership — the person
 *       claiming is by definition not a member yet.
 *     parameters:
 *       - in: header
 *         name: X-Order-Token
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Joined, attached to the order, and points awarded }
 *       403: { description: Not your order }
 *       409: { description: Somebody is already on this order }
 */
router.post('/:token/orders/:id/claim', joinLimiter, claimOrder);

/**
 * @openapi
 * /order/{token}/bookings:
 *   get:
 *     tags: [QR Ordering (public)]
 *     summary: The stays this member has asked for
 *   post:
 *     tags: [QR Ordering (public)]
 *     summary: Book a room from a scanned rooms code
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               roomId:   { type: string }
 *               checkIn:  { type: string, format: date }
 *               checkOut: { type: string, format: date, description: "Exclusive: leaving on the 5th frees the 5th" }
 *               note:     { type: string }
 *     responses:
 *       201: { description: Booked and held; the lodge still has to confirm it }
 *       401: { description: Not a member yet }
 *       409: { description: Those nights have just been taken }
 */
router.get('/:token/bookings', listOwnBookings);
router.post('/:token/bookings', guestWriteLimiter, bookRoomFromCode);

export default router;
