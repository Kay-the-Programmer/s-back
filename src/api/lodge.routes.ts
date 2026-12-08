/**
 * Lodge: rooms, bookings and room revenue.
 *
 * The whole app is a paid capability, so `requireModule` sits on the router
 * rather than on each route — one gate, no route added later that quietly
 * misses it.
 *
 * Beyond that, routes gate on PERMISSIONS, not on the store's business mode.
 * A lodge that also runs a restaurant switches `business_mode` for its till,
 * and a 403 on rooms because the till is in menu mode would strand a guest who
 * is standing at the desk waiting to be checked out.
 */
import express from 'express';
import {
    listRooms,
    createRoom,
    updateRoom,
    getAvailability,
    listBookings,
    getBooking,
    createBooking,
    updateBooking,
    checkIn,
    checkOut,
    cancelBooking,
    getRoomRevenue,
    addRoomPhotos,
    removeRoomPhoto,
    confirmBooking,
} from '../controllers/lodge.controller';
import upload from '../middleware/upload.middleware';
import { protect } from '../middleware/auth.middleware';
import { requirePermission } from '../auth/rbac';
import { requireModule } from '../middleware/entitlements.middleware';
import { MODULES } from '../services/plans';

const router = express.Router();

// Signed in, and on a tier that includes Lodge. Frontend hiding is UX; this is
// what stops an entry-tier shop calling the API directly.
router.use(protect, requireModule(MODULES.LODGE));

/**
 * @openapi
 * /lodge/rooms:
 *   get:
 *     tags: [Lodge]
 *     summary: Every room, with the booking holding it on a given date (default today)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: on
 *         schema: { type: string, format: date }
 *         description: The date to report each room's state for. Defaults to today.
 *     responses:
 *       200:
 *         description: Rooms with their current guest, if any
 *   post:
 *     tags: [Lodge]
 *     summary: Add a room (creates the room-night product for its type if needed)
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, rate]
 *             properties:
 *               name:      { type: string, description: 'Room name or number, e.g. "101"' }
 *               roomType:  { type: string, description: 'Defaults to "Standard Room"' }
 *               rate:      { type: number, description: 'Nightly rate' }
 *               costPrice: { type: number, description: 'Optional servicing cost per night' }
 *               capacity:  { type: integer }
 *               note:      { type: string }
 *     responses:
 *       201: { description: The room }
 *       409: { description: A room with that name already exists }
 */
router.route('/rooms')
    .get(requirePermission('bookings:operate'), listRooms)
    .post(requirePermission('rooms:manage'), createRoom);

/**
 * @openapi
 * /lodge/rooms/{id}:
 *   patch:
 *     tags: [Lodge]
 *     summary: Rename, retype, reprice or retire a room
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: The updated room }
 *       409: { description: The room still has a live booking on it }
 */
router.patch('/rooms/:id', requirePermission('rooms:manage'), updateRoom);

/**
 * Photographs of a room — what a guest is choosing between on their phone.
 * Multipart, field `photos`, up to four per call and six per room.
 */
router.post('/rooms/:id/photos', requirePermission('rooms:manage'), upload.array('photos', 4), addRoomPhotos);
router.delete('/rooms/:id/photos', requirePermission('rooms:manage'), removeRoomPhoto);

/**
 * @openapi
 * /lodge/availability:
 *   get:
 *     tags: [Lodge]
 *     summary: Which rooms are free across a date range (check-out exclusive)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: to
 *         required: true
 *         schema: { type: string, format: date }
 *     responses:
 *       200: { description: Each room, with the booking that clashes if one does }
 */
router.get('/availability', requirePermission('bookings:operate'), getAvailability);

/**
 * @openapi
 * /lodge/bookings:
 *   get:
 *     tags: [Lodge]
 *     summary: Bookings, filtered by status, date window (overlap) or guest
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [reserved, checked_in, checked_out, cancelled, no_show] }
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: q
 *         schema: { type: string }
 *         description: Guest name, phone or room name
 *     responses:
 *       200: { description: Bookings, newest arrival first }
 *   post:
 *     tags: [Lodge]
 *     summary: Book a room (refuses a clash with 409 ROOM_NOT_AVAILABLE)
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [roomId, guestName, checkIn, checkOut]
 *             properties:
 *               roomId:      { type: string }
 *               guestName:   { type: string }
 *               guestPhone:  { type: string }
 *               customerId:  { type: string, description: 'Links the stay to a customer record' }
 *               checkIn:     { type: string, format: date }
 *               checkOut:    { type: string, format: date, description: 'Exclusive: the day the guest leaves' }
 *               rate:        { type: number, description: "Overrides the room's rate for this stay" }
 *               note:        { type: string }
 *     responses:
 *       201: { description: The booking }
 *       409: { description: The room is taken over those dates }
 */
router.route('/bookings')
    .get(requirePermission('bookings:operate'), listBookings)
    .post(requirePermission('bookings:operate'), createBooking);

/**
 * @openapi
 * /lodge/bookings/{id}:
 *   get:
 *     tags: [Lodge]
 *     summary: One booking
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: The booking }
 *   patch:
 *     tags: [Lodge]
 *     summary: Amend a stay that has not been charged (guest, dates, rate, note)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: The updated booking }
 *       409: { description: Already charged, not live, or the new dates clash }
 */
router.route('/bookings/:id')
    .get(requirePermission('bookings:operate'), getBooking)
    .patch(requirePermission('bookings:operate'), updateBooking);

/**
 * @openapi
 * /lodge/bookings/{id}/check-in:
 *   post:
 *     tags: [Lodge]
 *     summary: Check the guest in, against the sale that paid for the stay
 *     description: >
 *       The guest pays on arrival. The client posts the sale through POST /sales
 *       FIRST and brings its id here, exactly as settling an open bill does.
 *       Idempotent against the same sale id, so the call can be retried safely.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [saleId]
 *             properties:
 *               saleId: { type: string }
 *     responses:
 *       200: { description: The booking, now checked in and paid }
 *       400: { description: The sale is missing or not in this shop }
 *       409: { description: Not waiting to be checked in, or already paid by another sale }
 */
// A booking sent from a phone is already holding the room; this is the desk
// saying it has seen it. Declining is `cancel`, below, which frees the room.
router.post('/bookings/:id/confirm', requirePermission('bookings:operate'), confirmBooking);
router.post('/bookings/:id/check-in', requirePermission('bookings:operate'), checkIn);

/**
 * @openapi
 * /lodge/bookings/{id}/check-out:
 *   post:
 *     tags: [Lodge]
 *     summary: Check the guest out
 *     description: >
 *       The money moved at check-in, so this is a status flip and no sale is
 *       posted. saleId is only needed for a stay that was checked in before the
 *       lodge charged on arrival and so is in the room unpaid. Idempotent.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               saleId:
 *                 type: string
 *                 description: Only for a stay that is still unpaid.
 *     responses:
 *       200: { description: The booking, now checked out }
 *       400: { description: The stay is unpaid, or the sale is not in this shop }
 *       409: { description: The guest is not checked in }
 */
router.post('/bookings/:id/check-out', requirePermission('bookings:operate'), checkOut);

/**
 * @openapi
 * /lodge/bookings/{id}/cancel:
 *   post:
 *     tags: [Lodge]
 *     summary: Cancel or no-show a stay that has not been charged
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reason: { type: string }
 *               noShow: { type: boolean, description: 'Record it as a no-show rather than a cancellation' }
 *     responses:
 *       200: { description: The booking, now cancelled }
 *       409: { description: Already charged, or no longer live }
 */
router.post('/bookings/:id/cancel', requirePermission('bookings:void'), cancelBooking);

/**
 * @openapi
 * /lodge/revenue:
 *   get:
 *     tags: [Lodge]
 *     summary: What the rooms earned, with occupancy, ADR and RevPAR
 *     description: >
 *       Revenue is dated by the SALE and uses the platform's one definition
 *       (accrual, ex-tax, net of discount, excluding cancelled). Occupancy is
 *       dated by the nights STAYED that fall inside the period.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: startDate
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: endDate
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Room revenue, nights, occupancy, ADR, RevPAR and breakdowns }
 */
router.get('/revenue', requirePermission('reports:dashboard'), getRoomRevenue);

export default router;
