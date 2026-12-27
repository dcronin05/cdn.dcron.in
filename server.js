const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const app = express();
const port = process.env.PORT || 3000;
const adminPassword = process.env.CDN_ADMIN_PASSWORD || 'fallback_secret';

const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.CDN_URL || '').replace(/\/+$/, '');
const SHORTLINK_BASE_URL = (process.env.SHORTLINK_BASE_URL || '').replace(/\/+$/, '');

const UPLOADS_TEMP_DIR = path.join(__dirname, 'uploads');

if (!fs.existsSync(UPLOADS_TEMP_DIR)) {
  fs.mkdirSync(UPLOADS_TEMP_DIR, { recursive: true });
}

// Storage Driver Selection
const STORAGE_DRIVER = process.env.STORAGE_DRIVER || (process.env.S3_ACCESS_KEY || process.env.MINIO_ROOT_USER ? 's3' : 'filesystem');
const STORAGE_DIR = path.resolve(process.env.STORAGE_DIR || process.env.STORAGE_PATH || path.join(__dirname, 'storage'));
// S3_* is the provider-neutral interface.  MINIO_* remains a temporary
// compatibility path for the existing deployment.
const bucketName = process.env.S3_BUCKET || process.env.MINIO_BUCKET || 'public';

console.log(`[Storage] Active driver: ${STORAGE_DRIVER}`);
if (STORAGE_DRIVER === 'filesystem') {
  console.log(`[Storage] Local storage path: ${STORAGE_DIR}`);
}

let shortlinks = {};     // shortCode -> relativeFilePath
let fileToShortcode = {}; // relativeFilePath -> shortCode
let fileCatalog = null;
let fileCatalogRefresh = null;
let shortlinksReadyResolve;
const shortlinksReady = new Promise(resolve => {
  shortlinksReadyResolve = resolve;
});

const DEFAULT_FILE_PAGE_SIZE = 24;
const MAX_FILE_PAGE_SIZE = 100;
const configuredFileCacheTtl = parseInt(process.env.FILE_CACHE_TTL_MS || '30000', 10);
const FILE_CACHE_TTL_MS = Number.isFinite(configuredFileCacheTtl)
  ? Math.max(1000, configuredFileCacheTtl)
  : 30000;

/**
 * Helper: Generate random 6-character shortcode.
 */
function generateShortCode() {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let result = '';
  for (let i = 0; i < 6; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

function encodePath(filePath) {
  return filePath
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

function getPublicUrl(req, filePath) {
  const safePath = encodePath(filePath);
  if (PUBLIC_URL) {
    return `${PUBLIC_URL}/${safePath}`;
  }
  return `https://cdn.dcron.in/${safePath}`;
}

function getShortUrl(req, code) {
  if (SHORTLINK_BASE_URL) {
    return `${SHORTLINK_BASE_URL}/s/${code}`;
  }
  return `https://dcron.in/s/${code}`;
}

/**
 * Storage Driver Interface & Implementations
 */
let storage = null;

if (STORAGE_DRIVER === 's3') {
  const Minio = require('minio');
  const minioClient = new Minio.Client({
    endPoint: process.env.S3_ENDPOINT || process.env.MINIO_ENDPOINT || 'minio',
    port: parseInt(process.env.S3_PORT || process.env.MINIO_PORT || '9000', 10),
    useSSL: (process.env.S3_USE_SSL || process.env.MINIO_USE_SSL) === 'true',
    accessKey: process.env.S3_ACCESS_KEY || process.env.MINIO_ROOT_USER || 'admin',
    secretKey: process.env.S3_SECRET_KEY || process.env.MINIO_ROOT_PASSWORD
  });

  storage = {
    init: function(callback) {
      minioClient.bucketExists(bucketName, (err, exists) => {
        if (err) return callback(err);
        if (!exists) {
          minioClient.makeBucket(bucketName, 'us-east-1', (err) => {
            if (err) return callback(err);
            // Public object access is deliberately opt-in.  SeaweedFS stays
            // private and this application becomes the public delivery edge.
            if (process.env.S3_SET_PUBLIC_READ !== 'true') return callback(null);
            const policy = {
              Version: "2012-10-17",
              Statement: [{
                Action: ["s3:GetObject"],
                Effect: "Allow",
                Principal: { AWS: ["*"] },
                Resource: [`arn:aws:s3:::${bucketName}/*`]
              }]
            };
            minioClient.setBucketPolicy(bucketName, JSON.stringify(policy), callback);
          });
        } else {
          callback(null);
        }
      });
    },

    loadShortlinks: function(callback) {
      let data = '';
      minioClient.getObject(bucketName, '_shortlinks.json', (err, dataStream) => {
        if (err) return callback(null, {}); // treat missing file as empty
        dataStream.on('data', (chunk) => data += chunk);
        dataStream.on('end', () => {
          try {
            callback(null, JSON.parse(data));
          } catch (e) {
            callback(null, {});
          }
        });
        dataStream.on('error', () => callback(null, {}));
      });
    },

    saveShortlinks: function(map, callback) {
      const buffer = Buffer.from(JSON.stringify(map, null, 2));
      minioClient.putObject(bucketName, '_shortlinks.json', buffer, buffer.length, {
        'Content-Type': 'application/json'
      }, callback);
    },

    listFiles: function(callback) {
      const stream = minioClient.listObjects(bucketName, '', true);
      const files = [];
      stream.on('data', (obj) => {
        if (obj.name && obj.name !== '_shortlinks.json') {
          files.push({
            name: obj.name,
            size: obj.size,
            lastModified: obj.lastModified
          });
        }
      });
      stream.on('error', (err) => callback(err));
      stream.on('end', () => callback(null, files));
    },

    saveFile: function(localTempPath, targetRelativePath, mimetype, callback) {
      const metaData = { 'Content-Type': mimetype || 'application/octet-stream' };
      minioClient.fPutObject(bucketName, targetRelativePath, localTempPath, metaData, callback);
    },

    deleteFile: function(targetRelativePath, callback) {
      minioClient.removeObject(bucketName, targetRelativePath, callback);
    },

    statFile: function(targetRelativePath, callback) {
      minioClient.statObject(bucketName, targetRelativePath, callback);
    },

    // `end` is the last byte wanted, itself included.
    readFile: function(targetRelativePath, start, end, callback) {
      minioClient.getPartialObject(bucketName, targetRelativePath, start, end - start + 1, callback);
    }
  };

} else {
  // Native Local Filesystem Driver
  if (!fs.existsSync(STORAGE_DIR)) {
    fs.mkdirSync(STORAGE_DIR, { recursive: true });
  }

  const shortlinksFilePath = path.join(STORAGE_DIR, '_shortlinks.json');

  function walkDir(currentDir, baseDir, fileList) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === '_shortlinks.json') continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walkDir(fullPath, baseDir, fileList);
      } else if (entry.isFile()) {
        const stat = fs.statSync(fullPath);
        const relPath = path.relative(baseDir, fullPath).replace(/\\/g, '/');
        fileList.push({
          name: relPath,
          size: stat.size,
          lastModified: stat.mtime
        });
      }
    }
  }

  storage = {
    init: function(callback) {
      if (!fs.existsSync(STORAGE_DIR)) {
        fs.mkdirSync(STORAGE_DIR, { recursive: true });
      }
      callback(null);
    },

    loadShortlinks: function(callback) {
      if (!fs.existsSync(shortlinksFilePath)) {
        return callback(null, {});
      }
      fs.readFile(shortlinksFilePath, 'utf8', (err, data) => {
        if (err) return callback(null, {});
        try {
          callback(null, JSON.parse(data));
        } catch (e) {
          callback(null, {});
        }
      });
    },

    saveShortlinks: function(map, callback) {
      fs.writeFile(shortlinksFilePath, JSON.stringify(map, null, 2), 'utf8', callback);
    },

    listFiles: function(callback) {
      try {
        const files = [];
        walkDir(STORAGE_DIR, STORAGE_DIR, files);
        callback(null, files);
      } catch (err) {
        callback(err);
      }
    },

    saveFile: function(localTempPath, targetRelativePath, mimetype, callback) {
      const destPath = path.resolve(STORAGE_DIR, targetRelativePath);
      // Ensure target stays within STORAGE_DIR
      if (!destPath.startsWith(STORAGE_DIR)) {
        return callback(new Error('Invalid destination path traversal.'));
      }
      const destDir = path.dirname(destPath);
      if (!fs.existsSync(destDir)) {
        fs.mkdirSync(destDir, { recursive: true });
      }
      fs.copyFile(localTempPath, destPath, callback);
    },

    deleteFile: function(targetRelativePath, callback) {
      const targetPath = path.resolve(STORAGE_DIR, targetRelativePath);
      if (!targetPath.startsWith(STORAGE_DIR)) {
        return callback(new Error('Invalid target path traversal.'));
      }
      if (fs.existsSync(targetPath)) {
        fs.unlink(targetPath, callback);
      } else {
        callback(null);
      }
    },

    statFile: function(targetRelativePath, callback) {
      const targetPath = path.resolve(STORAGE_DIR, targetRelativePath);
      if (!targetPath.startsWith(`${STORAGE_DIR}${path.sep}`)) {
        return callback(new Error('Invalid target path traversal.'));
      }
      fs.stat(targetPath, (err, stat) => {
        if (err || !stat.isFile()) return callback(err || new Error('Not a file.'));
        callback(null, { size: stat.size });
      });
    },

    // Only called after statFile accepted the same path.
    readFile: function(targetRelativePath, start, end, callback) {
      callback(null, fs.createReadStream(path.resolve(STORAGE_DIR, targetRelativePath), { start, end }));
    }
  };
}

/**
 * Sync Shortlinks helper
 */
function syncShortlinks() {
  storage.loadShortlinks((err, map) => {
    if (!err && map) {
      shortlinks = map;
      fileToShortcode = {};
      for (const [code, file] of Object.entries(shortlinks)) {
        fileToShortcode[file] = code;
      }
      console.log(`Loaded ${Object.keys(shortlinks).length} shortlinks from storage.`);
    }
    shortlinksReadyResolve();
  });
}

function persistShortlinks() {
  storage.saveShortlinks(shortlinks, (err) => {
    if (err) console.error('Error saving shortlinks:', err);
  });
}

storage.init((err) => {
  if (err) {
    console.error('Storage initialization failed:', err);
    shortlinksReadyResolve();
  } else {
    console.log('Storage initialized successfully.');
    syncShortlinks();
    refreshFileCatalog().catch(err => {
      console.error('Initial file catalog refresh failed:', err.message);
    });
  }
});

function invalidateFileCatalog() {
  fileCatalog = null;
}

function refreshFileCatalog(force = false) {
  const now = Date.now();
  if (!force && fileCatalog && now - fileCatalog.refreshedAt < FILE_CACHE_TTL_MS) {
    return Promise.resolve(fileCatalog.files);
  }

  if (fileCatalogRefresh) return fileCatalogRefresh;

  fileCatalogRefresh = shortlinksReady
    .then(() => new Promise((resolve, reject) => {
      storage.listFiles((err, files) => {
        if (err) return reject(err);

        let updatedShortlinks = false;
        const catalog = files.map(file => {
          let code = fileToShortcode[file.name];
          if (!code) {
            code = generateShortCode();
            shortlinks[code] = file.name;
            fileToShortcode[file.name] = code;
            updatedShortlinks = true;
          }
          return { ...file, shortCode: code };
        });

        if (updatedShortlinks) persistShortlinks();
        fileCatalog = { files: catalog, refreshedAt: Date.now() };
        resolve(catalog);
      });
    }))
    .finally(() => {
      fileCatalogRefresh = null;
    });

  return fileCatalogRefresh;
}

function getFileCategory(filename) {
  if (/\.(jpg|jpeg|png|gif|webp|svg)$/i.test(filename)) return 'image';
  if (/\.(mp4|webm|mov)$/i.test(filename)) return 'video';
  if (/\.(pdf|txt|md|doc|docx|json)$/i.test(filename)) return 'doc';
  if (/\.(zip|tar|gz|rar|7z)$/i.test(filename)) return 'archive';
  return 'other';
}

function sortFiles(files, sortKey, sortDirection) {
  const direction = sortDirection === 'asc' ? 1 : -1;
  return [...files].sort((a, b) => {
    let comparison = 0;
    if (sortKey === 'name') {
      comparison = a.name.localeCompare(b.name);
    } else if (sortKey === 'size') {
      comparison = (a.size || 0) - (b.size || 0);
    } else {
      comparison = new Date(a.lastModified) - new Date(b.lastModified);
    }

    if (comparison === 0) comparison = a.name.localeCompare(b.name);
    return comparison * direction;
  });
}

function publicFileDetails(req, file) {
  return {
    name: file.name,
    size: file.size,
    lastModified: file.lastModified,
    shortCode: file.shortCode,
    shortUrl: getShortUrl(req, file.shortCode),
    url: getPublicUrl(req, file.name)
  };
}

const upload = multer({ dest: 'uploads/' });

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

app.use(express.static('public'));
app.use(express.json());

/**
 * Authentication Middleware
 */
function requireAuth(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = req.query.token;
  if ((authHeader && authHeader === `Bearer ${adminPassword}`) || (token && token === adminPassword)) {
    next();
  } else {
    res.status(401).json({ error: 'Unauthorized: Invalid password' });
  }
}

// API: Public Config (Branding, Titles, Nav Configuration)
app.get('/api/config', (req, res) => {
  res.json({
    brandName: process.env.BRAND_NAME || 'dcron.in',
    brandSub: process.env.BRAND_SUB || 'cdn',
    brandTitle: process.env.BRAND_TITLE || 'Asset Manager & Drop Zone',
    brandSubtitle: process.env.BRAND_SUBTITLE || 'Public Object Storage & Asset CDN',
    showNavLinks: process.env.SHOW_NAV_LINKS !== 'false',
    shortlinkBaseUrl: SHORTLINK_BASE_URL
  });
});

// API: Auth Verification Endpoint
app.post('/api/auth/verify', requireAuth, (req, res) => {
  res.json({ ok: true });
});

// Shortlink 302 Redirect Handler (e.g. GET /s/x7K9pQ -> 302 to /path/to/file)
app.get('/s/:code', (req, res) => {
  const code = req.params.code;
  const fileName = shortlinks[code];
  if (fileName) {
    const directUrl = getPublicUrl(req, fileName);
    res.redirect(302, directUrl);
  } else {
    res.status(404).send('Shortlink not found');
  }
});

// API: List files (PUBLIC)
// Requests without query parameters retain the original array response for API
// clients. The UI uses the paginated response to keep initial payloads bounded.
app.get('/api/files', async (req, res) => {
  try {
    const files = await refreshFileCatalog();
    const hasPagination = Object.keys(req.query).length > 0;
    const query = String(req.query.q || '').trim().toLowerCase();
    const category = String(req.query.category || 'all').toLowerCase();
    const sortKey = ['name', 'size', 'date'].includes(req.query.sort) ? req.query.sort : 'date';
    const sortDirection = req.query.order === 'asc' ? 'asc' : 'desc';

    let filtered = files.filter(file => {
      const matchesSearch = !query || file.name.toLowerCase().includes(query);
      const matchesCategory = category === 'all' || getFileCategory(file.name) === category;
      return matchesSearch && matchesCategory;
    });
    filtered = sortFiles(filtered, sortKey, sortDirection);

    if (!hasPagination) {
      return res.json(filtered.map(file => publicFileDetails(req, file)));
    }

    const requestedPageSize = parseInt(req.query.pageSize, 10);
    const pageSize = Math.min(
      MAX_FILE_PAGE_SIZE,
      Math.max(1, Number.isFinite(requestedPageSize) ? requestedPageSize : DEFAULT_FILE_PAGE_SIZE)
    );
    const total = filtered.length;
    const totalPages = Math.ceil(total / pageSize);
    const requestedPage = parseInt(req.query.page, 10);
    const page = Math.max(
      1,
      Math.min(totalPages || 1, Number.isFinite(requestedPage) ? requestedPage : 1)
    );
    const start = (page - 1) * pageSize;

    res.json({
      files: filtered.slice(start, start + pageSize).map(file => publicFileDetails(req, file)),
      pagination: { page, pageSize, total, totalPages }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: Upload file (PROTECTED)
app.post('/api/upload', requireAuth, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

  const originalName = req.file.originalname;
  const tempPath = req.file.path;
  
  // Folder / Subdirectory support
  let folder = (req.body.folder || req.query.folder || '').trim().replace(/^[/\\]+/, '').replace(/[/\\]+$/, '');
  // Sanitize folder path
  folder = folder.replace(/\.\./g, '');
  const targetRelativePath = folder ? `${folder}/${originalName}` : originalName;

  // Assign shortcode
  let code = fileToShortcode[targetRelativePath];
  if (!code) {
    code = generateShortCode();
    shortlinks[code] = targetRelativePath;
    fileToShortcode[targetRelativePath] = code;
    persistShortlinks();
  }

  storage.saveFile(tempPath, targetRelativePath, req.file.mimetype, (err) => {
    fs.unlink(tempPath, (unlinkErr) => {
      if (unlinkErr) console.error("Failed to delete temp file:", unlinkErr);
    });

    if (err) return res.status(500).json({ error: err.message });

    invalidateFileCatalog();

    const shortUrl = getShortUrl(req, code);
    const directUrl = getPublicUrl(req, targetRelativePath);

    res.json({
      success: true,
      fileName: targetRelativePath,
      shortCode: code,
      shortUrl: shortUrl,
      directUrl: directUrl
    });
  });
});

// API: Delete file (PROTECTED)
app.delete('/api/files/*', requireAuth, (req, res) => {
  const targetRelativePath = req.params[0];
  if (!targetRelativePath) return res.status(400).json({ error: 'Missing filename' });

  // Remove shortlink mapping
  const code = fileToShortcode[targetRelativePath];
  if (code) {
    delete shortlinks[code];
    delete fileToShortcode[targetRelativePath];
    persistShortlinks();
  }

  storage.deleteFile(targetRelativePath, (err) => {
    if (err) return res.status(500).json({ error: err.message });
    invalidateFileCatalog();
    res.json({ success: true });
  });
});

function validObjectPath(filePath) {
  return Boolean(filePath) &&
    !filePath.startsWith('_') &&
    filePath.split('/').every(segment => segment && segment !== '.' && segment !== '..' && !segment.includes('\0'));
}

// What a browser may open. The type comes from the file's ending, never from the
// upload or from the content. HTML and everything not listed here can only be
// downloaded: this address also serves the admin page, which keeps its password in
// the browser, and a page opened from here could read it.
const TEXT = 'text/plain; charset=utf-8';
const OPEN_TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', heic: 'image/heic', bmp: 'image/bmp', ico: 'image/x-icon', tiff: 'image/tiff', tif: 'image/tiff',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac',
  txt: TEXT, md: TEXT, csv: TEXT, log: TEXT, json: TEXT, yml: TEXT, yaml: TEXT, toml: TEXT, ini: TEXT
};

/** The wanted bytes, null for the whole file, or false if there are none like that. */
function readRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  // Several ranges at once are allowed to be answered with the whole file.
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end && start < size ? { start, end } : false;
}

// Public delivery always flows through this application.  The S3 service can
// therefore remain private and does not need an anonymous bucket policy.
app.get('/*', (req, res) => {
  const objectPath = req.params[0];
  if (!validObjectPath(objectPath)) return res.sendStatus(404);

  storage.statFile(objectPath, (statErr, stat) => {
    if (statErr) return res.sendStatus(404);

    const fileName = objectPath.split('/').pop();
    const extension = (/\.([^.]+)$/.exec(fileName) || [])[1];
    const openType = extension && Object.hasOwn(OPEN_TYPES, extension.toLowerCase()) ? OPEN_TYPES[extension.toLowerCase()] : null;
    const range = readRange(req.headers.range, stat.size);

    res.set('Content-Type', openType || 'application/octet-stream');
    if (!openType || req.query.download !== undefined) res.attachment(fileName).set('Content-Type', openType || 'application/octet-stream');
    // A few old pictures have no ending, and browsers have to guess those to show them.
    if (extension) res.set('X-Content-Type-Options', 'nosniff');
    // An SVG opened by itself is a document and could run a script.
    if (openType === OPEN_TYPES.svg) res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; sandbox");
    res.set('Accept-Ranges', 'bytes');
    res.set('Cache-Control', 'public, max-age=2592000, immutable');

    if (range === false) return res.status(416).set('Content-Range', `bytes */${stat.size}`).set('Cache-Control', 'no-store').end();
    const { start, end } = range || { start: 0, end: stat.size - 1 };
    if (range) res.status(206).set('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    res.set('Content-Length', String(end - start + 1));
    if (req.method === 'HEAD' || stat.size === 0) return res.end();

    storage.readFile(objectPath, start, end, (readErr, dataStream) => {
      if (readErr) return res.destroy();
      dataStream.on('error', () => res.destroy());
      // A player that jumps ahead leaves; stop reading for it.
      res.on('close', () => dataStream.destroy());
      dataStream.pipe(res);
    });
  });
});

const server = app.listen(port, () => {
  console.log(`Asset Server listening on port ${port} (Driver: ${STORAGE_DRIVER})`);
});
server.setTimeout(0);
