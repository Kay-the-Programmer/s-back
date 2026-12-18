/**
 * Google Drive over plain REST (no googleapis dependency).
 *
 * Scope is `drive.file` only: the app sees the files and folders it created,
 * nothing else in the owner's Drive. That is also what keeps the consent
 * screen free of Google's restricted-scope security assessment.
 *
 * Env: GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET,
 *      GOOGLE_DRIVE_REDIRECT_URI (defaults to <API_PUBLIC_URL>/api/backups/google/callback).
 */
import axios from 'axios';

const SCOPES = ['https://www.googleapis.com/auth/drive.file', 'openid', 'email'];
const FOLDER = 'application/vnd.google-apps.folder';
export const ROOT_FOLDER_NAME = 'SalePilot Backups';

export const driveConfigured = () =>
    Boolean(process.env.GOOGLE_DRIVE_CLIENT_ID && process.env.GOOGLE_DRIVE_CLIENT_SECRET);

const redirectUri = () =>
    process.env.GOOGLE_DRIVE_REDIRECT_URI
    || `${(process.env.API_PUBLIC_URL || 'https://api.salepilot.space').replace(/\/+$/, '')}/api/backups/google/callback`;

export const authUrl = (state: string): string => {
    const q = new URLSearchParams({
        client_id: process.env.GOOGLE_DRIVE_CLIENT_ID || '',
        redirect_uri: redirectUri(),
        response_type: 'code',
        scope: SCOPES.join(' '),
        access_type: 'offline',
        prompt: 'consent', // always return a refresh token, even on reconnect
        include_granted_scopes: 'true',
        state,
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
};

export class DriveAuthError extends Error {}

export const exchangeCode = async (code: string): Promise<{ refreshToken: string; email: string | null }> => {
    const { data } = await axios.post('https://oauth2.googleapis.com/token', new URLSearchParams({
        code,
        client_id: process.env.GOOGLE_DRIVE_CLIENT_ID || '',
        client_secret: process.env.GOOGLE_DRIVE_CLIENT_SECRET || '',
        redirect_uri: redirectUri(),
        grant_type: 'authorization_code',
    }), { timeout: 15000 });
    if (!data.refresh_token) throw new DriveAuthError('Google did not return offline access.');
    if (!String(data.scope || '').includes('drive.file')) throw new DriveAuthError('Drive access was not granted.');
    let email: string | null = null;
    if (data.id_token) {
        try {
            const claims = JSON.parse(Buffer.from(String(data.id_token).split('.')[1], 'base64url').toString('utf8'));
            email = typeof claims.email === 'string' ? claims.email : null;
        } catch { /* email is cosmetic */ }
    }
    return { refreshToken: data.refresh_token, email };
};

export const accessToken = async (refreshToken: string): Promise<string> => {
    try {
        const { data } = await axios.post('https://oauth2.googleapis.com/token', new URLSearchParams({
            refresh_token: refreshToken,
            client_id: process.env.GOOGLE_DRIVE_CLIENT_ID || '',
            client_secret: process.env.GOOGLE_DRIVE_CLIENT_SECRET || '',
            grant_type: 'refresh_token',
        }), { timeout: 15000 });
        return data.access_token;
    } catch (e: any) {
        if (e?.response?.data?.error === 'invalid_grant') {
            throw new DriveAuthError('Google Drive access was removed. Reconnect Google Drive in Settings.');
        }
        throw e;
    }
};

export const revoke = async (refreshToken: string) => {
    await axios.post('https://oauth2.googleapis.com/revoke', new URLSearchParams({ token: refreshToken }), { timeout: 10000 })
        .catch(() => { /* already revoked is fine */ });
};

const api = (token: string) => axios.create({
    baseURL: 'https://www.googleapis.com',
    headers: { Authorization: `Bearer ${token}` },
    timeout: 120000,
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
});

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

export interface DriveFile { id: string; name: string; mimeType: string; createdTime: string; size?: string; }

export const listChildren = async (token: string, parentId: string, onlyFolders = false): Promise<DriveFile[]> => {
    const q = [`'${esc(parentId)}' in parents`, 'trashed = false'];
    if (onlyFolders) q.push(`mimeType = '${FOLDER}'`);
    const out: DriveFile[] = [];
    let pageToken: string | undefined;
    do {
        const { data } = await api(token).get('/drive/v3/files', {
            params: { q: q.join(' and '), fields: 'nextPageToken, files(id,name,mimeType,createdTime,size)', orderBy: 'createdTime desc', pageSize: 200, pageToken },
        });
        out.push(...data.files);
        pageToken = data.nextPageToken;
    } while (pageToken);
    return out;
};

export const createFolder = async (token: string, name: string, parentId?: string): Promise<string> => {
    const { data } = await api(token).post('/drive/v3/files', {
        name, mimeType: FOLDER, ...(parentId ? { parents: [parentId] } : {}),
    }, { params: { fields: 'id' } });
    return data.id;
};

/** Does this folder still exist and not sit in the bin? */
export const folderAlive = async (token: string, id: string): Promise<boolean> => {
    try {
        const { data } = await api(token).get(`/drive/v3/files/${encodeURIComponent(id)}`, { params: { fields: 'id,trashed' } });
        return !data.trashed;
    } catch (e: any) {
        if (e?.response?.status === 404) return false;
        throw e;
    }
};

export const uploadFile = async (token: string, parentId: string, name: string, mime: string, body: Buffer): Promise<string> => {
    const boundary = `sp${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    const meta = JSON.stringify({ name, parents: [parentId] });
    const multipart = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`),
        body,
        Buffer.from(`\r\n--${boundary}--`),
    ]);
    const { data } = await api(token).post('/upload/drive/v3/files', multipart, {
        params: { uploadType: 'multipart', fields: 'id' },
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    });
    return data.id;
};

export const download = async (token: string, fileId: string): Promise<Buffer> => {
    const { data } = await api(token).get(`/drive/v3/files/${encodeURIComponent(fileId)}`, {
        params: { alt: 'media' }, responseType: 'arraybuffer',
    });
    return Buffer.from(data);
};

export const trash = async (token: string, fileId: string) => {
    await api(token).patch(`/drive/v3/files/${encodeURIComponent(fileId)}`, { trashed: true });
};
