import { v2 as cloudinary } from 'cloudinary';
import streamifier from 'streamifier';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import dotenv from 'dotenv';

dotenv.config();

cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
});

const isCloudinaryConfigured = () =>
    !!(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);

// Local fallback storage. Served statically at /uploads (index.ts) and
// volume-mounted in docker-compose, so files survive container rebuilds.
// (__dirname is dist/services at runtime → ../../uploads = app root/uploads.)
const UPLOAD_ROOT = path.join(__dirname, '../../uploads');

const sanitizeSegment = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '') || 'misc';

/** How long a link to an ID document works. */
const PRIVATE_LINK_SECONDS = 10 * 60;
const PRIVATE_EXT: Record<string, string> = { '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };
const PRIVATE_DIR = path.join(UPLOAD_ROOT, 'verification');
const linkSignature = (name: string, until: string) =>
    crypto.createHmac('sha256', `private-file:${process.env.JWT_SECRET || 'CHANGE_ME_DEV_ONLY'}`).update(`${name}:${until}`).digest('hex');

/**
 * ID documents. They are not at any lasting public address: what is stored is
 * a name, and `privateLink` turns it into a link that stops working after ten
 * minutes. Older documents are stored as plain addresses and still open.
 */
export const savePrivateFile = async (file: Express.Multer.File): Promise<string> => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (isCloudinaryConfigured()) {
        const saved: any = await new Promise((resolve, reject) => {
            const up = cloudinary.uploader.upload_stream(
                { folder: 'salepilot/verification', type: 'authenticated', resource_type: 'image' },
                (error, result) => (result ? resolve(result) : reject(error || new Error('No result from Cloudinary'))),
            );
            streamifier.createReadStream(file.buffer).pipe(up);
        });
        return `private:${saved.format}:${saved.public_id}`;
    }
    const name = `${Date.now()}-${crypto.randomBytes(16).toString('hex')}${PRIVATE_EXT[ext] ? ext : '.jpg'}`;
    await fs.promises.mkdir(PRIVATE_DIR, { recursive: true });
    await fs.promises.writeFile(path.join(PRIVATE_DIR, name), file.buffer);
    return `/uploads/verification/${name}`;
};

export const privateLink = (stored: string): string => {
    const until = String(Math.floor(Date.now() / 1000) + PRIVATE_LINK_SECONDS);
    const cloud = /^private:([^:]+):(.+)$/.exec(stored);
    if (cloud) return cloudinary.utils.private_download_url(cloud[2], cloud[1], { type: 'authenticated', resource_type: 'image', expires_at: Number(until) });
    if (!stored.startsWith('/uploads/verification/')) return stored;
    const name = path.basename(stored);
    return `/api/verification/file/${name}?until=${until}&sig=${linkSignature(name, until)}`;
};

/** The file a link from `privateLink` points at, or null when the link is wrong or old. */
export const openPrivateLink = (name: string, until: unknown, sig: unknown): { file: string; type: string } | null => {
    const want = linkSignature(name, String(until));
    const given = String(sig || '');
    if (given.length !== want.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want))) return null;
    if (!(Number(until) > Date.now() / 1000) || path.basename(name) !== name) return null;
    return { file: path.join(PRIVATE_DIR, name), type: PRIVATE_EXT[path.extname(name).toLowerCase()] || 'application/octet-stream' };
};

const saveToLocalDisk = async (file: Express.Multer.File, folder: string): Promise<string> => {
    const safeFolder = sanitizeSegment(folder);
    const dir = path.join(UPLOAD_ROOT, safeFolder);
    await fs.promises.mkdir(dir, { recursive: true });

    // The stored extension decides the Content-Type express.static serves this
    // file with, so it must come from an allowlist and not from the uploader.
    // The old rule accepted any 2-5 character extension, which meant a file
    // named evil.html (or .svg) and merely *claimed* to be image/* by the
    // client's own Content-Type header was saved as .html and then served as a
    // document from the API origin — stored XSS. SVG is excluded for the same
    // reason: it is an executable document, not a flat image.
    const ALLOWED_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif']);
    const rawExt = path.extname(file.originalname || '').toLowerCase();
    const ext = ALLOWED_EXT.has(rawExt) ? rawExt : '.jpg';
    // Unguessable: /uploads is public, and this folder also holds ID documents.
    const name = `${Date.now()}-${crypto.randomBytes(16).toString("hex")}${ext}`;

    await fs.promises.writeFile(path.join(dir, name), file.buffer);
    const url = `/uploads/${safeFolder}/${name}`;
    console.log(`[Storage] Cloudinary not configured — saved locally: ${url}`);
    return url;
};

export const storageService = {
    async uploadFile(file: Express.Multer.File, folder: string = 'products'): Promise<string> {
        // No Cloudinary credentials → store on local disk instead of silently
        // returning a dead placeholder URL (which made every upload appear broken).
        if (!isCloudinaryConfigured()) {
            return saveToLocalDisk(file, folder);
        }

        return new Promise((resolve, reject) => {
            const uploadStream = cloudinary.uploader.upload_stream(
                {
                    folder: `salepilot/${folder}`,
                },
                (error, result) => {
                    if (error) {
                        console.error('[Storage] Error uploading file to Cloudinary:', error);
                        return reject(new Error('Failed to upload file'));
                    }
                    if (!result) {
                        return reject(new Error('No result from Cloudinary'));
                    }
                    console.log(`[Storage] File uploaded to Cloudinary: ${result.secure_url}`);
                    resolve(result.secure_url);
                }
            );
            streamifier.createReadStream(file.buffer).pipe(uploadStream);
        });
    },

    async deleteFile(fileUrl: string): Promise<void> {
        if (!fileUrl || typeof fileUrl !== 'string') return;

        try {
            // Skip base64
            if (fileUrl.startsWith('data:')) return;

            // Handle Cloudinary URLs
            // e.g. https://res.cloudinary.com/cloud_name/image/upload/v1234/salepilot/products/xyz.jpg
            if (fileUrl.includes('cloudinary.com')) {
                const splitUrl = fileUrl.split('/');
                const uploadIndex = splitUrl.findIndex(part => part === 'upload');

                if (uploadIndex !== -1 && uploadIndex + 2 < splitUrl.length) {
                    // Extract public_id starting after 'upload/v1234/'
                    const publicIdWithExt = splitUrl.slice(uploadIndex + 2).join('/');
                    const publicId = publicIdWithExt.split('.')[0]; // remove file extension

                    await cloudinary.uploader.destroy(publicId);
                    console.log(`[Storage] File deleted from Cloudinary: ${publicId}`);
                }
                return;
            }

            // Locally stored uploads: delete from disk, refusing any path that
            // resolves outside the uploads root.
            if (fileUrl.startsWith('/uploads/')) {
                const rel = fileUrl.slice('/uploads/'.length);
                const target = path.resolve(UPLOAD_ROOT, rel);
                if (!target.startsWith(path.resolve(UPLOAD_ROOT) + path.sep)) {
                    console.warn('[Storage] Refusing to delete outside uploads root:', fileUrl);
                    return;
                }
                await fs.promises.unlink(target).catch(() => { /* already gone */ });
                console.log(`[Storage] Local file deleted: ${fileUrl}`);
                return;
            }

            // Protect static assets
            if (fileUrl.startsWith('/images/')) {
                console.log('[Storage] Skipping delete - preserving static asset:', fileUrl);
                return;
            }

            console.log('[Storage] Skipping delete - unrecognized URL format:', fileUrl);
        } catch (error: any) {
            console.error('[Storage] Error deleting file:', error);
            // Don't throw to avoid blocking other operations
        }
    }
};
