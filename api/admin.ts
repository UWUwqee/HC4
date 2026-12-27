import 'dotenv/config';
import { createClient } from '@libsql/client';
import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { verifyToken } from '@clerk/backend';
import { clinicPublicSettingKeys, ensureSiteContent, getContentDatabase, readSiteContent, validateSiteContent } from './site-content-store.js';
import {
  APPOINTMENT_TIME_SLOTS,
  formatAppointmentTime,
  getEarliestAppointmentDate,
  getLatestAppointmentDate,
  getAppointmentTimePeriod,
  isAppointmentTimeAvailable,
} from '../src/appointmentSchedule.js';
import { COVERAGE_AREAS } from '../src/data/delfinSalongaClinicInfo.js';

type ApiRequest = IncomingMessage & { body?: unknown; headers: IncomingMessage['headers'] & { authorization?: string } };
type ApiResponse = ServerResponse & {
  status: (code: number) => ApiResponse;
  json: (body: unknown) => void;
};

let database: ReturnType<typeof createClient> | undefined;
const zones = new Set<string>(COVERAGE_AREAS);
const guardianRelationships = new Set(['Parent', 'Legal guardian', 'Other guardian']);

function getDatabase() {
  const url = process.env.TURSO_DATABASE_URL;
  const authToken = process.env.TURSO_AUTH_TOKEN;
  if (!url || !authToken) return null;
  database ??= createClient({ url, authToken });
  return database;
}

function text(value: unknown, limit: number) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function announcementImageId(value: unknown) {
  if (typeof value !== 'string') return null;
  return /^\/api\/content-image\?id=([0-9a-f-]{36})$/i.exec(value)?.[1] ?? null;
}

async function initializeAdminDatabase(db: ReturnType<typeof createClient>) {
  await db.batch([
    `CREATE TABLE IF NOT EXISTS appointment_requests (
      id TEXT PRIMARY KEY,
      owner_uid TEXT,
      reference_code TEXT NOT NULL UNIQUE,
      patient_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT,
      address TEXT,
      chief_complaint TEXT,
      age INTEGER,
      guardian_name TEXT,
      guardian_relationship TEXT,
      guardian_consent INTEGER NOT NULL DEFAULT 0,
      priority_categories TEXT NOT NULL DEFAULT '',
      attendance_consent INTEGER NOT NULL DEFAULT 0,
      early_arrival_consent INTEGER NOT NULL DEFAULT 0,
      zone TEXT NOT NULL,
      service_id TEXT NOT NULL,
      service_name TEXT NOT NULL,
      preferred_date TEXT NOT NULL,
      preferred_time TEXT NOT NULL,
      privacy_consent INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      chat_status TEXT NOT NULL DEFAULT 'closed',
      created_at TEXT NOT NULL,
      completed_at TEXT,
      missed_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS appointment_messages (
      id TEXT PRIMARY KEY,
      appointment_id TEXT NOT NULL,
      sender_uid TEXT NOT NULL,
      sender_role TEXT NOT NULL,
      sender_name TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS clinic_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS appointment_slot_settings (
      appointment_date TEXT NOT NULL,
      time_slot TEXT NOT NULL,
      capacity INTEGER NOT NULL DEFAULT 0,
      blocked INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (appointment_date, time_slot)
    )`,
    `CREATE TABLE IF NOT EXISTS appointment_chat_reads (
      appointment_id TEXT NOT NULL,
      user_uid TEXT NOT NULL,
      read_at TEXT NOT NULL,
      PRIMARY KEY (appointment_id, user_uid)
    )`,
  ], 'write');
  const columns = await db.execute('PRAGMA table_info(appointment_requests)');
  const columnNames = new Set(columns.rows.map((column) => String(column.name)));
  if (!columnNames.has('owner_uid')) {
    await db.execute('ALTER TABLE appointment_requests ADD COLUMN owner_uid TEXT');
  }
  if (!columnNames.has('chat_status')) {
    await db.execute("ALTER TABLE appointment_requests ADD COLUMN chat_status TEXT NOT NULL DEFAULT 'closed'");
  }
  if (!columnNames.has('completed_at')) {
    await db.execute('ALTER TABLE appointment_requests ADD COLUMN completed_at TEXT');
  }
  if (!columnNames.has('missed_at')) {
    await db.execute('ALTER TABLE appointment_requests ADD COLUMN missed_at TEXT');
  }
  if (!columnNames.has('address')) {
    await db.execute('ALTER TABLE appointment_requests ADD COLUMN address TEXT');
  }
  if (!columnNames.has('chief_complaint')) {
    await db.execute('ALTER TABLE appointment_requests ADD COLUMN chief_complaint TEXT');
  }
  if (!columnNames.has('attendance_consent')) {
    await db.execute('ALTER TABLE appointment_requests ADD COLUMN attendance_consent INTEGER NOT NULL DEFAULT 0');
  }
  if (!columnNames.has('age')) {
    await db.execute('ALTER TABLE appointment_requests ADD COLUMN age INTEGER');
  }
  if (!columnNames.has('guardian_name')) {
    await db.execute('ALTER TABLE appointment_requests ADD COLUMN guardian_name TEXT');
  }
  if (!columnNames.has('guardian_relationship')) {
    await db.execute('ALTER TABLE appointment_requests ADD COLUMN guardian_relationship TEXT');
  }
  if (!columnNames.has('guardian_consent')) {
    await db.execute('ALTER TABLE appointment_requests ADD COLUMN guardian_consent INTEGER NOT NULL DEFAULT 0');
  }
  if (!columnNames.has('early_arrival_consent')) {
    await db.execute('ALTER TABLE appointment_requests ADD COLUMN early_arrival_consent INTEGER NOT NULL DEFAULT 0');
  }
  if (!columnNames.has('priority_categories')) {
    await db.execute("ALTER TABLE appointment_requests ADD COLUMN priority_categories TEXT NOT NULL DEFAULT ''");
  }
  await db.execute(`
    UPDATE appointment_requests SET chat_status = 'closed'
    WHERE status = 'completed' AND chat_status NOT IN ('closed', 'deleted')
  `);
}

async function authenticate(request: ApiRequest) {
  const authorization = text(request.headers.authorization, 2000);
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!token) return null;
  try {
    const secretKey = process.env.CLERK_SECRET_KEY;
    if (!secretKey) throw new Error('CLERK_SECRET_KEY is not configured.');
    return await verifyToken(token, { secretKey });
  } catch {
    return null;
  }
}

function isAdmin(decoded: Awaited<ReturnType<typeof authenticate>>) {
  if (!decoded) return false;
  if ((decoded as unknown as { role?: string }).role === 'admin') return true;
  const metadata = (decoded as unknown as { public_metadata?: { role?: string }; metadata?: { role?: string } });
  if (metadata.public_metadata?.role === 'admin' || metadata.metadata?.role === 'admin') return true;
  const allowedUid = (process.env.ADMIN_USER_IDS ?? process.env.ADMIN_UIDS ?? '')
    .split(',')
    .map((uid) => uid.trim())
    .filter(Boolean);
  if (allowedUid.includes(decoded.sub)) return true;
  const allowedEmails = process.env.ADMIN_EMAILS?.split(',').map((email) => email.trim().toLowerCase()).filter(Boolean) ?? [];
  return decoded.email_verified === true
    && typeof decoded.email === 'string'
    && allowedEmails.includes(decoded.email.toLowerCase());
}

export default async function handler(request: ApiRequest, response: ApiResponse) {
  response.setHeader('Cache-Control', 'no-store');
  const decoded = await authenticate(request);
  if (!decoded) return response.status(401).json({ error: 'Authentication is required.' });

  if (request.method === 'GET' && new URL(request.url ?? '/', 'http://localhost').searchParams.get('mode') === 'role') {
    return response.status(200).json({ role: isAdmin(decoded) ? 'admin' : 'user' });
  }

  const db = getDatabase();
  if (!db) return response.status(503).json({ error: 'Turso database is not configured.' });

  const mode = new URL(request.url ?? '/', 'http://localhost').searchParams.get('mode');
  await initializeAdminDatabase(db);
  const admin = isAdmin(decoded);

  if (request.method === 'GET' && mode === 'site_content') {
    if (!admin) return response.status(403).json({ error: 'Admin permission is required.' });
    try {
      const { content, items } = await readSiteContent(db, true);
      return response.status(200).json({ content, items });
    } catch {
      return response.status(500).json({ error: 'Website content could not be loaded.' });
    }
  }

  if (request.method === 'GET' && mode === 'unread_messages') {
    if (admin) return response.status(200).json({ unreadCount: 0 });
    try {
      const result = await db.execute({
        sql: `SELECT COUNT(*) AS unread_count
              FROM appointment_messages AS message
              JOIN appointment_requests AS appointment ON appointment.id = message.appointment_id
              LEFT JOIN appointment_chat_reads AS chat_read
                ON chat_read.appointment_id = appointment.id AND chat_read.user_uid = ?
              WHERE appointment.owner_uid = ?
                AND appointment.chat_status != 'deleted'
                AND message.sender_role IN ('admin', 'assistant')
                AND message.message NOT LIKE 'This is an automated reminder.%'
                AND message.message NOT LIKE 'Reminder: Your appointment%'
                AND (chat_read.read_at IS NULL OR message.created_at > chat_read.read_at)`,
        args: [decoded.sub, decoded.sub],
      });
      return response.status(200).json({ unreadCount: Number(result.rows[0]?.unread_count ?? 0) });
    } catch (error) {
      console.error('Unread appointment messages could not be loaded:', error);
      return response.status(500).json({ error: 'Unread messages could not be loaded.' });
    }
  }

  const body = request.body && typeof request.body === 'object' ? request.body as Record<string, unknown> : {};
  const appointmentId = text(body.appointmentId, 128);
  const referenceCode = text(body.referenceCode, 80);

  if (request.method === 'GET') {
    try {
      if (admin) {
        const appointments = await db.execute(`SELECT * FROM appointment_requests ORDER BY created_at DESC, id DESC`);
        const messages = await db.execute(`SELECT * FROM appointment_messages ORDER BY created_at ASC`);
        const slotSettings = await db.execute(`SELECT appointment_date, time_slot, capacity, blocked FROM appointment_slot_settings ORDER BY appointment_date ASC, time_slot ASC`);
        return response.status(200).json({
          role: 'admin',
          appointments: appointments.rows.map((row) => ({ ...row })),
          messages: messages.rows.map((row) => ({ ...row })),
          slotSettings: slotSettings.rows.map((row) => ({ ...row })),
        });
      }

      const appointmentResult = appointmentId
        ? await db.execute({ sql: "SELECT * FROM appointment_requests WHERE id = ? AND owner_uid = ? AND chat_status != 'deleted'", args: [appointmentId, decoded.sub] })
        : await db.execute({ sql: "SELECT * FROM appointment_requests WHERE owner_uid = ? AND chat_status != 'deleted' ORDER BY created_at DESC", args: [decoded.sub] });
      const ids = appointmentResult.rows.map((row) => String(row.id));
      const chatResult = ids.length > 0
        ? await db.execute({ sql: `SELECT * FROM appointment_messages WHERE appointment_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at ASC`, args: ids })
        : { rows: [] };
      return response.status(200).json({ role: 'user', appointments: appointmentResult.rows, messages: chatResult.rows });
    } catch {
      return response.status(500).json({ error: 'Admin workspace data could not be loaded.' });
    }
  }

  if (request.method !== 'POST') {
    response.setHeader('Allow', 'GET, POST');
    return response.status(405).json({ error: 'Method not allowed.' });
  }

  const action = text(body.action, 30);
  try {
    if (action === 'create_walk_in_appointment') {
      if (!admin) return response.status(403).json({ error: 'Admin permission is required.' });
      const patientName = text(body.patientName, 120);
      const phone = text(body.phone, 32);
      const address = text(body.address, 250);
      const chiefComplaint = text(body.chiefComplaint, 2000);
      const zone = text(body.zone, 40);
      const serviceId = text(body.serviceId, 80);
      const preferredDate = text(body.preferredDate, 10);
      const preferredTime = text(body.preferredTime, 30);
      const age = body.age;
      const guardianName = text(body.guardianName, 120);
      const guardianRelationship = text(body.guardianRelationship, 60);
      const dateIsValid = /^\d{4}-\d{2}-\d{2}$/.test(preferredDate)
        && !Number.isNaN(Date.parse(`${preferredDate}T00:00:00Z`))
        && new Date(`${preferredDate}T00:00:00Z`).toISOString().slice(0, 10) === preferredDate;
      const now = new Date();
      const earliestDate = getEarliestAppointmentDate(now);
      const latestDate = getLatestAppointmentDate(now);

      if (patientName.length < 2) return response.status(400).json({ error: 'Enter the patient’s full name.' });
      if (phone && !/^\+639\d{9}$/.test(phone)) {
        return response.status(400).json({ error: 'Enter a Philippine mobile number with +63 and 10 digits, or leave it blank.' });
      }
      if (chiefComplaint.length < 2) return response.status(400).json({ error: 'Enter the reason for the appointment.' });
      if (typeof age !== 'number' || !Number.isInteger(age) || age < 0 || age > 110) {
        return response.status(400).json({ error: 'Enter a valid age from 0 to 110.' });
      }
      if (age <= 17 && (guardianName.length < 2 || !guardianRelationships.has(guardianRelationship))) {
        return response.status(400).json({ error: 'Enter the attending parent or guardian for patients aged 17 and younger.' });
      }
      if (!zones.has(zone)) return response.status(400).json({ error: 'Select a valid barangay.' });
      if (!/^[a-zA-Z0-9_-]{1,80}$/.test(serviceId)) return response.status(400).json({ error: 'Select a valid service.' });
      if (!dateIsValid || preferredDate < earliestDate || preferredDate > latestDate) {
        return response.status(400).json({ error: `Choose an appointment date between ${earliestDate} and ${latestDate} (Philippines time).` });
      }
      if (!APPOINTMENT_TIME_SLOTS.includes(preferredTime)
        || !isAppointmentTimeAvailable(preferredDate, preferredTime, now)) {
        return response.status(400).json({ error: 'Choose an available half-hour appointment time between 9:00 AM and 2:00 PM.' });
      }

      const contentDb = getContentDatabase();
      if (!contentDb) return response.status(503).json({ error: 'Appointment services are temporarily unavailable.' });
      await ensureSiteContent(contentDb);
      const serviceResult = await contentDb.execute({
        sql: `SELECT content_json FROM public_site_content
              WHERE content_type = 'service' AND content_id = ? AND published = 1 AND deleted = 0`,
        args: [serviceId],
      });
      if (!serviceResult.rows[0]) {
        return response.status(400).json({ error: 'Select a currently available appointment service.' });
      }
      const service = JSON.parse(String(serviceResult.rows[0].content_json)) as { title?: unknown };
      const serviceName = typeof service.title === 'string' ? service.title.trim().slice(0, 160) : '';
      if (!serviceName) return response.status(400).json({ error: 'The selected service is not configured for appointments.' });

      const id = randomUUID();
      const referenceCode = `MFHC-${randomBytes(4).toString('hex').toUpperCase()}`;
      const createdAt = new Date().toISOString();
      const transaction = await db.transaction('write');
      try {
        const occupiedSlot = await transaction.execute({
          sql: `SELECT 1 FROM appointment_requests
                WHERE preferred_date = ? AND preferred_time = ?
                  AND status IN ('pending', 'confirmed')
                LIMIT 1`,
          args: [preferredDate, preferredTime],
        });
        if (occupiedSlot.rows[0]) {
          await transaction.commit();
          return response.status(409).json({ error: 'This appointment time is already booked. Choose another time.' });
        }
        const slotSettings = await transaction.execute({
          sql: `SELECT blocked FROM appointment_slot_settings
                WHERE appointment_date = ? AND time_slot IN ('all_day', ?, ?)`,
          args: [preferredDate, preferredTime, getAppointmentTimePeriod(preferredTime)],
        });
        if (slotSettings.rows.some((setting) => Number(setting.blocked) === 1)) {
          await transaction.commit();
          return response.status(409).json({ error: 'The selected date or time is blocked. Choose another slot.' });
        }
        await transaction.execute({
          sql: `INSERT INTO appointment_requests (
            id, owner_uid, reference_code, patient_name, phone, address, chief_complaint, age,
            guardian_name, guardian_relationship, guardian_consent, priority_categories,
            zone, service_id, service_name, preferred_date, preferred_time, privacy_consent,
            attendance_consent, early_arrival_consent, status, chat_status, created_at
          ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?, ?, ?, ?, 0, 0, 0, 'confirmed', 'closed', ?)`,
          args: [
            id, referenceCode, patientName, phone, address, chiefComplaint, age,
            age <= 17 ? guardianName : null,
            age <= 17 ? guardianRelationship : null,
            zone, serviceId, serviceName, preferredDate, preferredTime, createdAt,
          ],
        });
        await transaction.commit();
      } catch (error) {
        await transaction.rollback();
        throw error;
      }
      return response.status(201).json({
        appointmentId: id,
        referenceCode,
        preferredDate,
        preferredTime,
        patientName,
        serviceName,
        zone,
        status: 'confirmed',
      });
    }

    if (action === 'mark_chat_read') {
      if (admin) return response.status(403).json({ error: 'Only patient accounts can mark patient messages as read.' });
      if (!appointmentId) return response.status(400).json({ error: 'Appointment is required.' });
      const appointment = await db.execute({
        sql: "SELECT id FROM appointment_requests WHERE id = ? AND owner_uid = ? AND chat_status != 'deleted'",
        args: [appointmentId, decoded.sub],
      });
      if (appointment.rows.length === 0) return response.status(404).json({ error: 'Appointment conversation not found.' });
      const latestMessage = await db.execute({
        sql: "SELECT MAX(created_at) AS latest_read_at FROM appointment_messages WHERE appointment_id = ? AND sender_role IN ('admin', 'assistant')",
        args: [appointmentId],
      });
      const readAt = latestMessage.rows[0]?.latest_read_at;
      if (typeof readAt !== 'string') return response.status(200).json({ appointmentId, markedRead: true });
      await db.execute({
        sql: `INSERT INTO appointment_chat_reads (appointment_id, user_uid, read_at)
              VALUES (?, ?, ?)
              ON CONFLICT(appointment_id, user_uid) DO UPDATE SET read_at = excluded.read_at`,
        args: [appointmentId, decoded.sub, readAt],
      });
      return response.status(200).json({ appointmentId, markedRead: true });
    }

    if (action === 'patient_cancel') {
      if (admin) return response.status(403).json({ error: 'Use the admin appointment controls to update this request.' });
      if (!appointmentId) return response.status(400).json({ error: 'Appointment is required.' });
      const result = await db.execute({
        sql: `UPDATE appointment_requests SET status = 'cancelled'
              WHERE id = ? AND owner_uid = ? AND status IN ('pending', 'confirmed')`,
        args: [appointmentId, decoded.sub],
      });
      if (result.rowsAffected === 0) {
        const appointment = await db.execute({
          sql: 'SELECT status FROM appointment_requests WHERE id = ? AND owner_uid = ?',
          args: [appointmentId, decoded.sub],
        });
        if (appointment.rows.length === 0) return response.status(404).json({ error: 'Appointment was not found.' });
        return response.status(409).json({ error: 'Only pending or accepted appointments can be cancelled.' });
      }
      return response.status(200).json({ appointmentId, status: 'cancelled' });
    }

    if (action === 'upload_announcement_image') {
      if (!admin) return response.status(403).json({ error: 'Admin permission is required.' });
      const contentId = text(body.contentId, 80);
      const imageData = text(body.imageData, 3_000_000);
      if (!/^[a-zA-Z0-9_-]{1,80}$/.test(contentId)) {
        return response.status(400).json({ error: 'Select a valid announcement before uploading an image.' });
      }
      const dataUrl = /^data:(image\/(?:webp|jpeg|png));base64,([A-Za-z0-9+/]+={0,2})$/.exec(imageData);
      if (!dataUrl) return response.status(400).json({ error: 'Upload a valid WEBP, JPEG, or PNG image.' });
      const imageBytes = Buffer.from(dataUrl[2], 'base64');
      if (imageBytes.length === 0 || imageBytes.length > 2 * 1024 * 1024
        || imageBytes.toString('base64') !== dataUrl[2]) {
        return response.status(400).json({ error: 'The optimized image must be smaller than 2 MB.' });
      }
      const contentDb = getContentDatabase();
      if (!contentDb) return response.status(503).json({ error: 'Announcement image storage is not configured.' });
      await ensureSiteContent(contentDb);
      const imageId = randomUUID();
      await contentDb.execute({
        sql: `INSERT INTO announcement_images (image_id, image_data, mime_type, created_at, created_by)
              VALUES (?, ?, ?, ?, ?)`,
        args: [imageId, imageBytes, dataUrl[1], new Date().toISOString(), decoded.sub],
      });
      return response.status(201).json({ imageUrl: `/api/content-image?id=${imageId}` });
    }

    if (action === 'save_site_content') {
      if (!admin) return response.status(403).json({ error: 'Admin permission is required.' });
      if (typeof body.published !== 'boolean') return response.status(400).json({ error: 'Choose whether to publish this item.' });
      const contentType = text(body.contentType, 20);
      const contentId = text(body.contentId, 80);
      const content = validateSiteContent(contentType, contentId, body.content);
      if (!content) return response.status(400).json({ error: 'Enter valid website content for all required fields.' });
      const contentDb = getContentDatabase();
      if (!contentDb) return response.status(503).json({ error: 'Website content storage is not configured.' });
      await ensureSiteContent(contentDb);
      const previous = contentType === 'news'
        ? await contentDb.execute({
          sql: "SELECT content_json FROM public_site_content WHERE content_type = 'news' AND content_id = ?",
          args: [contentId],
        })
        : null;
      const previousContent = previous?.rows[0]
        ? JSON.parse(String(previous.rows[0].content_json)) as Record<string, unknown>
        : null;
      const previousImageId = announcementImageId(previousContent?.imageUrl);
      const nextImageId = contentType === 'news' ? announcementImageId(content.imageUrl) : null;
      if (nextImageId) {
        const image = await contentDb.execute({
          sql: 'SELECT image_id FROM announcement_images WHERE image_id = ?',
          args: [nextImageId],
        });
        if (image.rows.length === 0) return response.status(400).json({ error: 'Upload the announcement image again before saving.' });
      }
      const now = new Date().toISOString();
      await contentDb.execute({
        sql: `INSERT INTO public_site_content
              (content_type, content_id, content_json, published, updated_at, updated_by)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(content_type, content_id) DO UPDATE SET
                content_json = excluded.content_json, published = excluded.published,
                deleted = 0, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        args: [contentType, contentId, JSON.stringify(content), body.published ? 1 : 0, now, decoded.sub],
      });
      if (previousImageId && previousImageId !== nextImageId) {
        await contentDb.execute({ sql: 'DELETE FROM announcement_images WHERE image_id = ?', args: [previousImageId] });
      }
      return response.status(200).json({ contentType, contentId, published: body.published, updatedAt: now });
    }

    if (action === 'delete_site_content') {
      if (!admin) return response.status(403).json({ error: 'Admin permission is required.' });
      const contentType = text(body.contentType, 20);
      const contentId = text(body.contentId, 80);
      if (!['service', 'news', 'outreach'].includes(contentType) || !/^[a-zA-Z0-9_-]{1,80}$/.test(contentId)) {
        return response.status(400).json({ error: 'Select a valid website content item.' });
      }
      const contentDb = getContentDatabase();
      if (!contentDb) return response.status(503).json({ error: 'Website content storage is not configured.' });
      await ensureSiteContent(contentDb);
      const existing = contentType === 'news'
        ? await contentDb.execute({
          sql: "SELECT content_json FROM public_site_content WHERE content_type = 'news' AND content_id = ? AND deleted = 0",
          args: [contentId],
        })
        : null;
      const existingContent = existing?.rows[0]
        ? JSON.parse(String(existing.rows[0].content_json)) as Record<string, unknown>
        : null;
      const result = await contentDb.execute({
        sql: 'UPDATE public_site_content SET deleted = 1, published = 0, updated_at = ?, updated_by = ? WHERE content_type = ? AND content_id = ? AND deleted = 0',
        args: [new Date().toISOString(), decoded.sub, contentType, contentId],
      });
      if (result.rowsAffected === 0) return response.status(404).json({ error: 'Website content item was not found.' });
      const imageId = announcementImageId(existingContent?.imageUrl);
      if (imageId) await contentDb.execute({ sql: 'DELETE FROM announcement_images WHERE image_id = ?', args: [imageId] });
      return response.status(200).json({ contentType, contentId, deleted: true });
    }

    if (action === 'save_public_setting') {
      if (!admin) return response.status(403).json({ error: 'Admin permission is required.' });
      const key = text(body.key, 80);
      const value = text(body.value, 2000);
      if (!clinicPublicSettingKeys.includes(key as typeof clinicPublicSettingKeys[number])) {
        return response.status(400).json({ error: 'Select a valid clinic information field.' });
      }
      const contentDb = getContentDatabase();
      if (!contentDb) return response.status(503).json({ error: 'Clinic information storage is not configured.' });
      await ensureSiteContent(contentDb);
      const now = new Date().toISOString();
      await contentDb.execute({
        sql: `INSERT INTO clinic_public_settings (setting_key, setting_value, updated_at, updated_by)
              VALUES (?, ?, ?, ?)
              ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value,
                updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        args: [key, value, now, decoded.sub],
      });
      return response.status(200).json({ key, value, updatedAt: now });
    }

    if (action === 'save_public_settings') {
      if (!admin) return response.status(403).json({ error: 'Admin permission is required.' });
      const settings = body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings)
        ? body.settings as Record<string, unknown>
        : null;
      if (!settings) return response.status(400).json({ error: 'Enter valid clinic information.' });
      const entries = Object.entries(settings);
      if (entries.length === 0 || entries.some(([key, value]) => (
        !clinicPublicSettingKeys.includes(key as typeof clinicPublicSettingKeys[number])
        || typeof value !== 'string' || value.trim().length > 2000
      ))) return response.status(400).json({ error: 'Enter valid values for clinic information.' });
      const contentDb = getContentDatabase();
      if (!contentDb) return response.status(503).json({ error: 'Clinic information storage is not configured.' });
      await ensureSiteContent(contentDb);
      const now = new Date().toISOString();
      await contentDb.batch(entries.map(([key, value]) => ({
        sql: `INSERT INTO clinic_public_settings (setting_key, setting_value, updated_at, updated_by)
              VALUES (?, ?, ?, ?)
              ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value,
                updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        args: [key, (value as string).trim(), now, decoded.sub],
      })), 'write');
      return response.status(200).json({ updatedAt: now });
    }

    if (action === 'save_slot_settings') {
      if (!admin) return response.status(403).json({ error: 'Admin permission is required.' });
      const appointmentDate = text(body.date, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(appointmentDate)
        || Number.isNaN(Date.parse(`${appointmentDate}T00:00:00Z`))
        || new Date(`${appointmentDate}T00:00:00Z`).toISOString().slice(0, 10) !== appointmentDate) {
        return response.status(400).json({ error: 'Choose a valid date.' });
      }
      if (typeof body.dateBlocked !== 'boolean'
        || typeof body.morningBlocked !== 'boolean'
        || typeof body.afternoonBlocked !== 'boolean') {
        return response.status(400).json({ error: 'Choose valid date and time blocking options.' });
      }
      const updatedAt = new Date().toISOString();
      const settings = [
        { timeSlot: 'all_day', capacity: 0, blocked: body.dateBlocked },
        { timeSlot: 'morning', capacity: 0, blocked: body.morningBlocked },
        { timeSlot: 'afternoon', capacity: 0, blocked: body.afternoonBlocked },
        { timeSlot: 'no preference', capacity: 0, blocked: false },
      ];
      await db.batch(settings.map(({ timeSlot, capacity, blocked }) => ({
        sql: `INSERT INTO appointment_slot_settings (appointment_date, time_slot, capacity, blocked, updated_at)
              VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(appointment_date, time_slot) DO UPDATE SET
                capacity = excluded.capacity, blocked = excluded.blocked, updated_at = excluded.updated_at`,
        args: [appointmentDate, timeSlot, capacity, blocked ? 1 : 0, updatedAt],
      })), 'write');
      return response.status(200).json({
        date: appointmentDate,
        slotSettings: settings.map(({ timeSlot, capacity, blocked }) => ({
          appointment_date: appointmentDate,
          time_slot: timeSlot,
          capacity,
          blocked: blocked ? 1 : 0,
        })),
      });
    }

    if (action === 'delete_chat') {
      if (!admin) return response.status(403).json({ error: 'Admin permission is required.' });
      if (!appointmentId) return response.status(400).json({ error: 'Appointment is required.' });
      const appointment = await db.execute({
        sql: 'SELECT id FROM appointment_requests WHERE id = ?',
        args: [appointmentId],
      });
      if (appointment.rows.length === 0) return response.status(404).json({ error: 'Appointment not found.' });
      await db.execute({
        sql: "UPDATE appointment_requests SET chat_status = 'deleted' WHERE id = ?",
        args: [appointmentId],
      });
      return response.status(200).json({ appointmentId, archived: true });
    }

    if (action === 'missed') {
      if (!admin) return response.status(403).json({ error: 'Admin permission is required.' });
      if (!appointmentId && !referenceCode) return response.status(400).json({ error: 'Appointment is required.' });
      const transaction = await db.transaction('write');
      try {
        const now = new Date().toISOString();
        const result = await transaction.execute({
          sql: `UPDATE appointment_requests
                SET status = 'missed', missed_at = ?,
                    chat_status = CASE WHEN chat_status = 'deleted' THEN 'deleted' ELSE 'closed' END
                WHERE ${appointmentId ? 'id = ?' : 'reference_code = ?'} AND status = 'confirmed'`,
          args: [now, appointmentId || referenceCode],
        });
        if (result.rowsAffected === 0) {
          await transaction.rollback();
          const target = appointmentId
            ? await db.execute({ sql: 'SELECT status FROM appointment_requests WHERE id = ?', args: [appointmentId] })
            : await db.execute({ sql: 'SELECT status FROM appointment_requests WHERE reference_code = ?', args: [referenceCode] });
          if (target.rows.length === 0) return response.status(404).json({ error: 'Appointment not found.' });
          return response.status(409).json({ error: 'Only accepted appointments can be marked as missed.' });
        }
        await transaction.execute({
          sql: `INSERT INTO appointment_messages
                (id, appointment_id, sender_uid, sender_role, sender_name, message, created_at)
                SELECT ?, id, 'clinic-system', 'admin', 'Health Center', ?, ?
                FROM appointment_requests WHERE ${appointmentId ? 'id = ?' : 'reference_code = ?'} LIMIT 1`,
          args: [
            randomUUID(),
            'Your appointment was marked as missed because you did not attend at the scheduled time. This appointment is now closed, and you may submit a new appointment request.\n\nNamarkahang hindi nadaluhan ang iyong appointment at isinara na ang booking na ito. Maaari ka nang magsumite ng bagong appointment request.',
            now,
            appointmentId || referenceCode,
          ],
        });
        await transaction.commit();
        return response.status(200).json({ appointmentId, referenceCode, status: 'missed' });
      } catch (error) {
        await transaction.rollback();
        throw error;
      }
    }

    if (action === 'approve' || action === 'cancel' || action === 'complete') {
      if (!admin) return response.status(403).json({ error: 'Admin permission is required.' });
      if (!appointmentId && !referenceCode) return response.status(400).json({ error: 'Appointment is required.' });
      const status = action === 'approve' ? 'confirmed'
        : action === 'complete' ? 'completed'
          : 'cancelled';
      const result = action === 'approve'
        ? await db.execute({
          sql: `UPDATE appointment_requests SET status = 'confirmed'
                WHERE ${appointmentId ? 'id = ?' : 'reference_code = ?'} AND status = 'pending'
                AND NOT EXISTS (
                  SELECT 1 FROM appointment_slot_settings
                  WHERE appointment_date = appointment_requests.preferred_date
                    AND time_slot IN (
                      'all_day',
                      appointment_requests.preferred_time,
                      CASE
                        WHEN appointment_requests.preferred_time = 'morning' THEN 'morning'
                        WHEN appointment_requests.preferred_time IN ('afternoon', 'no preference') THEN 'afternoon'
                        WHEN CAST(substr(appointment_requests.preferred_time, 1, 2) AS INTEGER) < 12 THEN 'morning'
                        ELSE 'afternoon'
                      END
                    )
                    AND blocked = 1
                )`,
          args: [appointmentId || referenceCode],
        })
        : action === 'complete'
          ? appointmentId
            ? await db.execute({ sql: "UPDATE appointment_requests SET status = 'completed', completed_at = ?, chat_status = CASE WHEN chat_status = 'deleted' THEN 'deleted' ELSE 'closed' END WHERE id = ? AND status = 'confirmed'", args: [new Date().toISOString(), appointmentId] })
            : await db.execute({ sql: "UPDATE appointment_requests SET status = 'completed', completed_at = ?, chat_status = CASE WHEN chat_status = 'deleted' THEN 'deleted' ELSE 'closed' END WHERE reference_code = ? AND status = 'confirmed'", args: [new Date().toISOString(), referenceCode] })
        : appointmentId
          ? await db.execute({ sql: 'UPDATE appointment_requests SET status = ? WHERE id = ?', args: [status, appointmentId] })
          : await db.execute({ sql: 'UPDATE appointment_requests SET status = ? WHERE reference_code = ?', args: [status, referenceCode] });
      if (result.rowsAffected === 0 && action === 'approve') {
        const target = appointmentId
          ? await db.execute({ sql: 'SELECT * FROM appointment_requests WHERE id = ?', args: [appointmentId] })
          : await db.execute({ sql: 'SELECT * FROM appointment_requests WHERE reference_code = ?', args: [referenceCode] });
        if (target.rows.length === 0) return response.status(404).json({ error: 'Appointment not found.' });
        const row = target.rows[0];
        const setting = await db.execute({
          sql: `SELECT time_slot, capacity, blocked FROM appointment_slot_settings WHERE appointment_date = ?`,
          args: [String(row.preferred_date)],
        });
        const allSettings = setting.rows;
        const fullDayBlocked = allSettings.some((item) => item.time_slot === 'all_day' && Number(item.blocked) === 1);
        const slotSetting = allSettings.find((item) => item.time_slot === row.preferred_time);
        const periodSetting = allSettings.find((item) => item.time_slot === getAppointmentTimePeriod(String(row.preferred_time)));
        if (fullDayBlocked || Number(slotSetting?.blocked) === 1 || Number(periodSetting?.blocked) === 1) {
          return response.status(409).json({ error: 'This appointment date or time slot is blocked. Unblock it before accepting the request.' });
        }
        if (String(row.status) !== 'pending') return response.status(409).json({ error: 'Only pending appointment requests can be accepted.' });
        return response.status(409).json({ error: 'This appointment could not be accepted. Refresh and try again.' });
      }
      if (result.rowsAffected === 0 && action === 'complete') {
        const target = appointmentId
          ? await db.execute({ sql: 'SELECT status FROM appointment_requests WHERE id = ?', args: [appointmentId] })
          : await db.execute({ sql: 'SELECT status FROM appointment_requests WHERE reference_code = ?', args: [referenceCode] });
        if (target.rows.length === 0) return response.status(404).json({ error: 'Appointment not found.' });
        return response.status(409).json({ error: 'Only accepted appointments can be marked completed.' });
      }
      if (result.rowsAffected === 0) return response.status(404).json({ error: 'Appointment not found.' });
      if (action === 'approve') {
        const approved = await db.execute({
          sql: 'SELECT service_name, preferred_date, preferred_time FROM appointment_requests WHERE id = ? OR reference_code = ? LIMIT 1',
          args: [appointmentId, referenceCode],
        });
        const appointment = approved.rows[0];
        if (appointment) {
          const now = new Date().toISOString();
          const appointmentTime = formatAppointmentTime(String(appointment.preferred_time));
          const message = `Your appointment request for ${String(appointment.service_name)} on ${String(appointment.preferred_date)} at ${appointmentTime} has been accepted.\n\nYou may cancel it from Messages. To request a schedule change, reply in this conversation and clinic staff will assist you.\n\nKumpirmado na ang iyong appointment para sa ${String(appointment.service_name)} sa ${String(appointment.preferred_date)}, ${appointmentTime}. Maaari mo itong kanselahin sa Messages. Para humiling ng pagbabago sa iskedyul, mag-reply sa pag-uusap na ito.`;
          await db.batch([
            { sql: "UPDATE appointment_requests SET chat_status = 'open' WHERE id = ? OR reference_code = ?", args: [appointmentId, referenceCode] },
            {
              sql: `INSERT INTO appointment_messages
                    (id, appointment_id, sender_uid, sender_role, sender_name, message, created_at)
                    SELECT ?, id, 'clinic-system', 'admin', 'Health Center', ?, ?
                    FROM appointment_requests WHERE id = ? OR reference_code = ? LIMIT 1`,
              args: [randomUUID(), message, now, appointmentId, referenceCode],
            },
          ], 'write');
        }
      }
      return response.status(200).json({ appointmentId, status });
    }

    if (action === 'chat_open' || action === 'chat_close') {
      if (!admin) return response.status(403).json({ error: 'Admin permission is required.' });
      if (!appointmentId) return response.status(400).json({ error: 'Appointment is required.' });
      const existing = await db.execute({ sql: 'SELECT status, chat_status FROM appointment_requests WHERE id = ?', args: [appointmentId] });
      if (existing.rows.length === 0) return response.status(404).json({ error: 'Appointment not found.' });
      if (String(existing.rows[0].chat_status) === 'deleted') {
        return response.status(409).json({ error: 'This conversation has been deleted.' });
      }
      if (action === 'chat_open' && ['completed', 'missed'].includes(String(existing.rows[0].status))) {
        return response.status(409).json({ error: 'This appointment conversation is closed.' });
      }
      const chatStatus = action === 'chat_open' ? 'open' : 'closed';
      await db.execute({ sql: 'UPDATE appointment_requests SET chat_status = ? WHERE id = ?', args: [chatStatus, appointmentId] });
      return response.status(200).json({ appointmentId, chatStatus });
    }

    if (action === 'message') {
      const message = text(body.message, 2000);
      if (!appointmentId || !message) return response.status(400).json({ error: 'Appointment and message are required.' });
      const appointment = await db.execute({ sql: 'SELECT * FROM appointment_requests WHERE id = ?', args: [appointmentId] });
      if (appointment.rows.length === 0) return response.status(404).json({ error: 'Appointment not found.' });
      const row = appointment.rows[0];
      if (String(row.chat_status) === 'deleted') return response.status(410).json({ error: 'This conversation has been deleted.' });
      if (String(row.status) === 'missed') return response.status(409).json({ error: 'This appointment conversation is closed.' });
      if (!admin && String(row.owner_uid) !== decoded.sub) return response.status(403).json({ error: 'You cannot access this chat.' });
      if (!admin && String(row.chat_status) === 'closed') return response.status(403).json({ error: 'This chat has been closed by the admin.' });
      const id = randomUUID();
      await db.execute({
        sql: `INSERT INTO appointment_messages (id, appointment_id, sender_uid, sender_role, sender_name, message, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [id, appointmentId, decoded.sub, admin ? 'admin' : 'user', admin ? 'ADMIN' : text(body.senderName, 120) || 'Patient', message, new Date().toISOString()],
      });
      return response.status(201).json({ id, message });
    }

    return response.status(400).json({ error: 'Unknown action.' });
  } catch {
    return response.status(500).json({ error: 'The action could not be completed.' });
  }
}
