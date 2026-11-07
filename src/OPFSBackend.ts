/**
 * OPFS (Origin Private File System) Backend
 *
 * Native browser filesystem with:
 * - Fast file I/O (optimized for large files)
 * - Streaming support via createWritable()
 * - Persistent storage
 * - No serialization overhead
 */

/// <reference path="./globals.d.ts" />
import { isMissingFile } from './missingFile.js'

import type { FileSystemBackend, FileStats, FileEntry, WriteBinaryBatchEntry, WriteBinaryBatchOptions } from './types.js'

export class OPFSBackend implements FileSystemBackend {
  readonly name = 'opfs'
  private rootPromise: Promise<FileSystemDirectoryHandle> | null = null

  // Default namespace directory
  private static readonly DEFAULT_NAMESPACE = 'siglum-files'

  // Instance namespace (allows separate storage per backend instance)
  private readonly namespace: string

  // Sync handle cache for worker contexts (100x faster I/O)
  private syncHandleCache = new Map<string, FileSystemSyncAccessHandle>()

  constructor(namespace?: string) {
    this.namespace = namespace ?? OPFSBackend.DEFAULT_NAMESPACE
  }

  private async getRoot(): Promise<FileSystemDirectoryHandle> {
    if (!this.rootPromise) {
      this.rootPromise = (async () => {
        const opfsRoot = await navigator.storage.getDirectory()
        return opfsRoot.getDirectoryHandle(this.namespace, { create: true })
      })().catch((e) => {
        // Reset promise on error to allow retry
        this.rootPromise = null
        throw e
      })
    }
    return this.rootPromise
  }

  private normalizePath(path: string): string {
    // Remove leading slash for OPFS (it uses relative paths from root)
    let normalized = path
    if (normalized.startsWith('/')) {
      normalized = normalized.slice(1)
    }
    // Remove trailing slash
    if (normalized.endsWith('/') && normalized.length > 0) {
      normalized = normalized.slice(0, -1)
    }
    // Normalize multiple slashes
    normalized = normalized.replace(/\/+/g, '/')
    return normalized
  }

  private getPathParts(path: string): string[] {
    const normalized = this.normalizePath(path)
    if (!normalized) return []
    return normalized.split('/')
  }

  private async getDirectoryHandle(
    path: string,
    options: { create?: boolean } = {}
  ): Promise<FileSystemDirectoryHandle> {
    const root = await this.getRoot()
    const parts = this.getPathParts(path)

    let current = root
    for (const part of parts) {
      current = await current.getDirectoryHandle(part, { create: options.create })
    }
    return current
  }

  private async getParentAndName(
    path: string,
    options: { createParents?: boolean } = {}
  ): Promise<{ parent: FileSystemDirectoryHandle; name: string }> {
    const parts = this.getPathParts(path)
    if (parts.length === 0) {
      throw new Error('Invalid path: root has no parent')
    }

    const name = parts.pop()!
    const root = await this.getRoot()

    let parent = root
    for (const part of parts) {
      parent = await parent.getDirectoryHandle(part, { create: options.createParents })
    }

    return { parent, name }
  }

  private async getFileForRead(path: string): Promise<File> {
    try {
      const handle = await this.getFileHandle(path)
      return await handle.getFile()
    } catch (error) {
      // Keep the existing missing-path contract without hiding permission or
      // transient storage failures behind an ENOENT.
      if (error instanceof DOMException && error.name === 'NotFoundError') {
        throw new Error('ENOENT: no such file or directory: ' + path)
      }
      throw error
    }
  }

  async readFile(path: string): Promise<string> {
    const file = await this.getFileForRead(path)
    return file.text()
  }

  async readBinary(path: string): Promise<Uint8Array> {
    const file = await this.getFileForRead(path)
    return new Uint8Array(await file.arrayBuffer())
  }

  async writeFile(path: string, content: string): Promise<void> {
    const { parent, name } = await this.getParentAndName(path, { createParents: true })
    const fileHandle = await parent.getFileHandle(name, { create: true })
    const writable = await fileHandle.createWritable()
    await writable.write(content)
    await writable.close()
  }

  async writeBinary(path: string, content: Uint8Array): Promise<void> {
    const { parent, name } = await this.getParentAndName(path, { createParents: true })
    const fileHandle = await parent.getFileHandle(name, { create: true })
    const writable = await fileHandle.createWritable()
    await writable.write(content)
    await writable.close()
  }

  async deleteFile(path: string): Promise<void> {
    try {
      const { parent, name } = await this.getParentAndName(path)
      await parent.removeEntry(name)
    } catch {
      throw new Error(`ENOENT: no such file or directory: ${path}`)
    }
  }

  async exists(path: string): Promise<boolean> {
    try {
      const parts = this.getPathParts(path)
      if (parts.length === 0) {
        // Root always exists
        return true
      }

      const { parent, name } = await this.getParentAndName(path)

      // Try as file first
      try {
        await parent.getFileHandle(name)
        return true
      } catch {
        // Not a file, try as directory
        try {
          await parent.getDirectoryHandle(name)
          return true
        } catch {
          return false
        }
      }
    } catch {
      return false
    }
  }

  async stat(path: string): Promise<FileStats> {
    const parts = this.getPathParts(path)

    if (parts.length === 0) {
      // Root directory
      return {
        size: 0,
        isDirectory: true,
        isFile: false,
        mtime: new Date(0)
      }
    }

    let parent: FileSystemDirectoryHandle
    let name: string
    try {
      ({ parent, name } = await this.getParentAndName(path))
    } catch {
      throw new Error(`ENOENT: no such file or directory: ${path}`)
    }

    // Try as file first
    try {
      const fileHandle = await parent.getFileHandle(name)
      const file = await fileHandle.getFile()
      return {
        size: file.size,
        isDirectory: false,
        isFile: true,
        mtime: new Date(file.lastModified)
      }
    } catch {
      // Try as directory
      try {
        await parent.getDirectoryHandle(name)
        return {
          size: 0,
          isDirectory: true,
          isFile: false,
          mtime: new Date(0) // OPFS doesn't track directory mtime
        }
      } catch {
        throw new Error(`ENOENT: no such file or directory: ${path}`)
      }
    }
  }

  async mkdir(path: string): Promise<void> {
    await this.getDirectoryHandle(path, { create: true })
  }

  async rmdir(path: string, options?: { recursive?: boolean }): Promise<void> {
    const parts = this.getPathParts(path)
    if (parts.length === 0) {
      throw new Error('Cannot remove root directory')
    }

    const { parent, name } = await this.getParentAndName(path)
    await parent.removeEntry(name, { recursive: options?.recursive })
  }

  async readdir(path: string): Promise<FileEntry[]> {
    const dir = this.getPathParts(path).length === 0
      ? await this.getRoot()
      : await this.getDirectoryHandle(path)

    const entries: FileEntry[] = []
    const prefix = this.normalizePath(path)
    const pathPrefix = prefix ? '/' + prefix + '/' : '/'

    // Use values() iterator which has better TypeScript support
    // Cast to async iterable since TS types may be incomplete
    const dirAsIterable = dir as unknown as AsyncIterable<[string, FileSystemHandle]>
    for await (const [name, handle] of dirAsIterable) {
      entries.push({
        name,
        path: pathPrefix + name,
        isDirectory: handle.kind === 'directory'
      })
    }

    return entries.sort((a, b) => {
      // Directories first, then alphabetical
      if (a.isDirectory !== b.isDirectory) {
        return a.isDirectory ? -1 : 1
      }
      return a.name.localeCompare(b.name)
    })
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    // OPFS doesn't have native rename, so copy + delete
    const content = await this.readBinary(oldPath)
    await this.writeBinary(newPath, content)
    await this.deleteFile(oldPath)
  }

  async copyFile(src: string, dest: string): Promise<void> {
    const content = await this.readBinary(src)
    await this.writeBinary(dest, content)
  }

  /**
   * Get a file handle for direct access (useful for WASM)
   * This allows the WASM compiler to read files directly
   */
  async getFileHandle(path: string): Promise<FileSystemFileHandle> {
    const { parent, name } = await this.getParentAndName(path)
    return parent.getFileHandle(name)
  }

  /**
   * Get a directory handle for direct access
   */
  async getDirectoryHandleForPath(path: string): Promise<FileSystemDirectoryHandle> {
    const parts = this.getPathParts(path)
    if (parts.length === 0) {
      return this.getRoot()
    }
    return this.getDirectoryHandle(path)
  }

  /**
   * Read multiple files in parallel (more efficient for batch reads)
   */
  async readBinaryBatch(paths: string[]): Promise<Map<string, Uint8Array>> {
    const results = new Map<string, Uint8Array>()
    const directories = new Map<string, Promise<FileSystemDirectoryHandle>>()
    const parentFor = (parts: string[]) => {
      if (!directories.has('')) directories.set('', this.getRoot())
      let parent = directories.get('')!
      let path = ''
      for (const part of parts) {
        path = path ? path + '/' + part : part
        if (!directories.has(path)) directories.set(path, parent.then(directory => directory.getDirectoryHandle(part)))
        parent = directories.get(path)!
      }
      return parent
    }

    const outcomes = await Promise.all(paths.map(async path => {
      const parts = this.getPathParts(path)
      const name = parts.pop()
      if (!name) return null
      try {
        const parent = await parentFor(parts)
        const handle = await parent.getFileHandle(name)
        const file = await handle.getFile()
        return new Uint8Array(await file.arrayBuffer())
      } catch (error) {
        if (isMissingFile(error)) return null
        throw error
      }
    }))
    outcomes.forEach((data, index) => {
      if (data) results.set(paths[index], data)
    })

    return results
  }

  /**
   * Write multiple files in parallel with directory handle caching
   * Significantly faster than individual writes for large batches
   */
  async writeBinaryBatch(
    entries: WriteBinaryBatchEntry[],
    options: WriteBinaryBatchOptions = {}
  ): Promise<void> {
    const { createParents = true, onProgress, concurrency = 20 } = options
    const total = entries.length
    let completed = 0

    if (total === 0) {
      onProgress?.(0, 0)
      return
    }

    // Cache directory handles for performance
    const dirCache = new Map<string, FileSystemDirectoryHandle>()
    const root = await this.getRoot()
    dirCache.set('', root)

    const getOrCreateDir = async (dirPath: string): Promise<FileSystemDirectoryHandle> => {
      if (dirCache.has(dirPath)) {
        return dirCache.get(dirPath)!
      }

      // Build path incrementally, caching each level
      const parts = dirPath.split('/').filter(p => p)
      let current = root
      let currentPath = ''

      for (const part of parts) {
        currentPath = currentPath ? `${currentPath}/${part}` : part
        if (dirCache.has(currentPath)) {
          current = dirCache.get(currentPath)!
        } else {
          current = await current.getDirectoryHandle(part, { create: createParents })
          dirCache.set(currentPath, current)
        }
      }

      return current
    }

    // Process in batches to limit concurrent operations
    for (let i = 0; i < entries.length; i += concurrency) {
      const batch = entries.slice(i, i + concurrency)

      await Promise.all(batch.map(async ({ path, content }) => {
        const normalized = this.normalizePath(path)
        const parts = normalized.split('/').filter(p => p)
        const fileName = parts.pop()!
        const dirPath = parts.join('/')

        const dir = await getOrCreateDir(dirPath)
        const handle = await dir.getFileHandle(fileName, { create: true })
        const writable = await handle.createWritable()
        await writable.write(content)
        await writable.close()
        completed++
      }))

      onProgress?.(completed, total)
    }

    // Clear cache to free memory
    dirCache.clear()
  }

  // ============================================================================
  // Sync Access Handle Methods (Worker-only, 100x faster I/O)
  // ============================================================================

  /**
   * Get or create a sync access handle for a file
   * Only works in Web Worker contexts
   *
   * IMPORTANT: Call closeSyncHandle() when done to release the lock
   */
  async getSyncAccessHandle(path: string): Promise<FileSystemSyncAccessHandle> {
    const normalized = this.normalizePath(path)

    // Return cached handle if available
    const cached = this.syncHandleCache.get(normalized)
    if (cached) {
      return cached
    }

    // Get file handle and create sync access handle
    const { parent, name } = await this.getParentAndName(path)
    const fileHandle = await parent.getFileHandle(name, { create: true })
    const syncHandle = await fileHandle.createSyncAccessHandle()

    this.syncHandleCache.set(normalized, syncHandle)
    return syncHandle
  }

  /**
   * Synchronously read from a file using its sync access handle
   * Must call getSyncAccessHandle() first to open the handle
   *
   * @param path - File path
   * @param buffer - Buffer to read into
   * @param offset - Byte offset in file to start reading from
   * @returns Number of bytes read
   */
  readSync(path: string, buffer: Uint8Array, offset: number = 0): number {
    const normalized = this.normalizePath(path)
    const handle = this.syncHandleCache.get(normalized)
    if (!handle) {
      throw new Error(`No sync handle open for: ${path}. Call getSyncAccessHandle() first.`)
    }
    return handle.read(buffer, { at: offset })
  }

  /**
   * Synchronously write to a file using its sync access handle
   * Must call getSyncAccessHandle() first to open the handle
   *
   * @param path - File path
   * @param buffer - Data to write
   * @param offset - Byte offset in file to start writing at
   * @returns Number of bytes written
   */
  writeSync(path: string, buffer: Uint8Array, offset: number = 0): number {
    const normalized = this.normalizePath(path)
    const handle = this.syncHandleCache.get(normalized)
    if (!handle) {
      throw new Error(`No sync handle open for: ${path}. Call getSyncAccessHandle() first.`)
    }
    return handle.write(buffer, { at: offset })
  }

  /**
   * Flush pending writes to disk synchronously
   */
  flushSync(path: string): void {
    const normalized = this.normalizePath(path)
    const handle = this.syncHandleCache.get(normalized)
    if (!handle) {
      throw new Error(`No sync handle open for: ${path}. Call getSyncAccessHandle() first.`)
    }
    handle.flush()
  }

  /**
   * Get the size of a file via its sync handle
   */
  getSizeSync(path: string): number {
    const normalized = this.normalizePath(path)
    const handle = this.syncHandleCache.get(normalized)
    if (!handle) {
      throw new Error(`No sync handle open for: ${path}. Call getSyncAccessHandle() first.`)
    }
    return handle.getSize()
  }

  /**
   * Truncate a file via its sync handle
   */
  truncateSync(path: string, newSize: number): void {
    const normalized = this.normalizePath(path)
    const handle = this.syncHandleCache.get(normalized)
    if (!handle) {
      throw new Error(`No sync handle open for: ${path}. Call getSyncAccessHandle() first.`)
    }
    handle.truncate(newSize)
  }

  /**
   * Close a sync access handle and remove from cache
   * MUST be called to release the file lock
   */
  closeSyncHandle(path: string): void {
    const normalized = this.normalizePath(path)
    const handle = this.syncHandleCache.get(normalized)
    if (handle) {
      handle.close()
      this.syncHandleCache.delete(normalized)
    }
  }

  /**
   * Close all open sync handles
   * Call this when cleaning up the worker
   */
  closeAllSyncHandles(): void {
    for (const [_path, handle] of this.syncHandleCache) {
      try {
        handle.close()
      } catch {
        // Handle may already be closed
      }
    }
    this.syncHandleCache.clear()
  }

  /**
   * Check if a sync handle is open for a path
   */
  hasSyncHandle(path: string): boolean {
    const normalized = this.normalizePath(path)
    return this.syncHandleCache.has(normalized)
  }

  /**
   * Read entire file synchronously using a temporary sync handle
   * Convenience method that opens, reads, and closes the handle
   */
  async readBinarySync(path: string): Promise<Uint8Array> {
    const handle = await this.getSyncAccessHandle(path)
    try {
      const size = handle.getSize()
      const buffer = new Uint8Array(size)
      handle.read(buffer, { at: 0 })
      return buffer
    } finally {
      this.closeSyncHandle(path)
    }
  }

  /**
   * Write entire file synchronously using a temporary sync handle
   * Convenience method that opens, writes, and closes the handle
   */
  async writeBinarySync(path: string, content: Uint8Array): Promise<void> {
    // Ensure parent directories exist first (async operation)
    const { parent, name } = await this.getParentAndName(path, { createParents: true })
    await parent.getFileHandle(name, { create: true })

    const handle = await this.getSyncAccessHandle(path)
    try {
      handle.truncate(0)
      handle.write(content, { at: 0 })
      handle.flush()
    } finally {
      this.closeSyncHandle(path)
    }
  }
}

export const opfsBackend = new OPFSBackend()
