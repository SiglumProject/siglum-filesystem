# Filesystem usage

See the [quick start](../README.md#quick-start) for installation and basic file I/O.

## Auto-mounting with Fallback

The `mountAuto` method automatically selects the best available backend:

```typescript
import { fileSystem } from '@siglum/filesystem'

// Uses OPFS if available, falls back to IndexedDB
const backend = await fileSystem.mountAuto('/documents')
console.log(`Using ${backend.name} backend`)  // 'opfs' or 'indexeddb'
```

Automatic selection keeps the saved IndexedDB backend. For Siglum projects, it
also recovers existing IndexedDB documents when OPFS has no project files, including
an OPFS preference saved by an older version before a document was opened. The
check reads file names in `/src/` and legacy top-level `.tex` paths. Compiler
caches and empty directories are excluded. When both stores contain project
files, selection keeps OPFS. An incomplete storage inspection raises a retryable
error before mounting a backend.

OPFS text and binary reads preserve browser access and read errors. Missing
paths continue to report `ENOENT`.

### Force a Specific Backend

```typescript
// Force OPFS (throws if not available)
await fileSystem.mountAuto('/documents', { backend: 'opfs' })

// Force IndexedDB
await fileSystem.mountAuto('/legacy', { backend: 'indexeddb' })

// Explicit auto (same as default)
await fileSystem.mountAuto('/data', { backend: 'auto' })
```

### Check OPFS Availability

```typescript
import { isOPFSAvailable } from '@siglum/filesystem'

if (isOPFSAvailable()) {
  console.log('OPFS is supported!')
}
```

### Check Backend Type

```typescript
// Get the backend type for a mounted path
const type = fileSystem.getBackendType('/documents')  // 'opfs', 'indexeddb', or null
```

## Manual Backend Selection

For direct control, import and mount backends explicitly:

```typescript
import { fileSystem, opfsBackend } from '@siglum/filesystem'
import { indexedDBBackend } from '@siglum/filesystem/IndexedDBBackend'

fileSystem.mount('/documents', opfsBackend)
fileSystem.mount('/legacy', indexedDBBackend)
```

## Batch Operations

For reading multiple files efficiently:

```typescript
const paths = ['/documents/a.txt', '/documents/b.txt', '/documents/c.txt']
const raw = await fileSystem.readBinaryBatch(paths)
const decoded = await fileSystem.readBinaryBatch(paths, { autoDecompress: true })
// Both return Map<string, Uint8Array>; only missing files are omitted.
// Read/decompression failures reject the batch without changing stored bytes.
```

For writing multiple files with progress tracking:

```typescript
const entries = [
  { path: '/documents/a.txt', content: new Uint8Array([1, 2, 3]) },
  { path: '/documents/b.txt', content: new Uint8Array([4, 5, 6]) },
]

await fileSystem.writeBinaryBatch(entries, {
  createParents: true,
  onProgress: (completed, total) => console.log(`${completed}/${total}`),
  concurrency: 20,  // parallel writes (default: 20)
})
```

## Web Worker Support

Module workers can use the public package API through your application's bundler.
Select the backend in the page and send its name to the worker so both contexts
use the same storage.

```typescript
// In the page
import { getBestBackend } from '@siglum/filesystem'

const backend = await getBestBackend()
const worker = new Worker(new URL('./filesystem.worker.ts', import.meta.url), {
  type: 'module',
})
worker.onmessage = ({ data }) => console.log(data)
worker.postMessage({ backend: backend.name, path: '/main.tex' })
```

```typescript
// filesystem.worker.ts
import { getBackend } from '@siglum/filesystem'

self.onmessage = async ({ data: { backend: name, path } }) => {
  try {
    const backend = await getBackend(name)
    const data = await backend.readBinary(path)
    self.postMessage({ path, data })
  } catch (error) {
    self.postMessage({
      path,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
```

Direct backend paths exclude the service's mount prefix. For example, the file
at `/documents/main.tex` through the service is `/main.tex` inside the backend.
The worker example uses the default storage namespace. For a namespaced mount, pass the
same namespace to the worker and mount it with an explicit backend preference
through `FileSystemService.mountAuto`.

### Storage Constants

Access the underlying storage identifiers (useful for direct IndexedDB/OPFS access):

```typescript
import {
  IDB_NAME,        // 'siglum_filesystem'
  IDB_VERSION,     // 1
  IDB_FILES_STORE, // 'files'
  IDB_DIRS_STORE,  // 'directories'
  OPFS_ROOT        // ''
} from '@siglum/filesystem/constants'
```

## Backends

### OPFS (Origin Private File System)

Fast, persistent storage using the browser's Origin Private File System API.
- Streaming file access

### IndexedDB

Fallback for browsers without OPFS support.
- Uses the same file and directory API

## API

### FileSystemService

#### Mounting

- `mount(path, backend)` - Mount a backend at a path
- `mountAuto(path, options?)` - Mount with automatic backend selection
- `unmount(path)` - Unmount a backend
- `getMounts()` - List all mount points
- `isMounted(path)` - Check if a path has a mounted backend
- `getBackendType(path)` - Get backend type ('opfs' | 'indexeddb' | null)

#### File Operations

- `readFile(path)` - Read text content
- `writeFile(path, content, options?)` - Write text content
- `readBinary(path)` - Read binary data
- `writeBinary(path, data, options?)` - Write binary data
- `readBinaryBatch(paths, options?)` - Read multiple files efficiently (returns `Map<string, Uint8Array>`)
- `writeBinaryBatch(entries, options?)` - Write multiple files with progress tracking
- `deleteFile(path)` - Delete a file
- `copyFile(src, dest)` - Copy a file
- `rename(oldPath, newPath)` - Rename or move a file

#### Directory Operations

- `mkdir(path)` - Create directory (and parents)
- `rmdir(path, options?)` - Remove directory (`{ recursive?: boolean }`)
- `readdir(path)` - List directory contents (returns `FileEntry[]`)

#### Query Operations

- `exists(path)` - Check if path exists
- `stat(path)` - Get file/directory stats (returns `FileStats`)

#### Events

- `subscribe(handler)` - Subscribe to filesystem events, returns unsubscribe function

### Types

```typescript
interface FileStats {
  size: number
  isDirectory: boolean
  isFile: boolean
  mtime: Date
}

interface FileEntry {
  name: string
  path: string
  isDirectory: boolean
}

type FileSystemEvent =
  | { type: 'file:created'; path: string }
  | { type: 'file:modified'; path: string }
  | { type: 'file:deleted'; path: string }
  | { type: 'directory:created'; path: string }
  | { type: 'directory:deleted'; path: string }
```
