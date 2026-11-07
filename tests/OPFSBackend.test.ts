import { describe, expect, spyOn, test } from 'bun:test'
import { OPFSBackend } from '../src/OPFSBackend'

describe('OPFS reads', () => {
  const path = '/src/welcome.tex'

  test('preserves ENOENT for a missing file or parent directory', async () => {
    const backend = new OPFSBackend()
    spyOn(backend, 'getFileHandle').mockRejectedValue(new DOMException('Missing', 'NotFoundError'))

    await expect(backend.readFile(path)).rejects.toThrow('ENOENT: no such file or directory: ' + path)
    await expect(backend.readBinary(path)).rejects.toThrow('ENOENT: no such file or directory: ' + path)
  })

  test('reports a temporarily unreadable file as a read error', async () => {
    const backend = new OPFSBackend()
    const failure = new DOMException('The file is temporarily unavailable', 'NotReadableError')
    const handle = {
      getFile: async () => { throw failure }
    } as unknown as FileSystemFileHandle
    spyOn(backend, 'getFileHandle').mockResolvedValue(handle)

    await expect(backend.readFile(path)).rejects.toBe(failure)
    await expect(backend.readBinary(path)).rejects.toBe(failure)
  })

  test('reports errors while reading the file data', async () => {
    const backend = new OPFSBackend()
    const failure = new DOMException('The read was interrupted', 'AbortError')
    const file = new File(['draft contents'], 'welcome.tex')
    spyOn(file, 'text').mockRejectedValue(failure)
    spyOn(file, 'arrayBuffer').mockRejectedValue(failure)
    const handle = { getFile: async () => file } as unknown as FileSystemFileHandle
    spyOn(backend, 'getFileHandle').mockResolvedValue(handle)

    await expect(backend.readFile(path)).rejects.toBe(failure)
    await expect(backend.readBinary(path)).rejects.toBe(failure)
  })
})


describe('OPFS batch reads', () => {
  test('reuses shared directory handles and omits only missing files', async () => {
    const backend = new OPFSBackend('synthetic-batch')
    const lookups: string[] = []
    const directory = (path: string): FileSystemDirectoryHandle => ({
      getDirectoryHandle: async (name: string) => {
        lookups.push(path + '/' + name)
        return directory(path + '/' + name)
      },
      getFileHandle: async (name: string) => {
        if (name === 'missing.bin') throw new DOMException('Missing', 'NotFoundError')
        return { getFile: async () => new File([new Uint8Array([name.charCodeAt(0)])], name) }
      }
    } as unknown as FileSystemDirectoryHandle)
    spyOn(backend as any, 'getRoot').mockResolvedValue(directory(''))
    const result = await backend.readBinaryBatch(['/src/chapters/a.bin', '/src/chapters/b.bin', '/src/c.bin', '/src/missing.bin'])
    expect(lookups).toEqual(['/src', '/src/chapters'])
    expect([...result.keys()]).toEqual(['/src/chapters/a.bin', '/src/chapters/b.bin', '/src/c.bin'])
    expect(result.get('/src/chapters/b.bin')).toEqual(new Uint8Array([98]))
  })

  test('rejects an unreadable file instead of omitting it', async () => {
    const backend = new OPFSBackend('synthetic-batch')
    const failure = new DOMException('Temporarily unreadable', 'NotReadableError')
    const root = { getFileHandle: async () => ({ getFile: async () => { throw failure } }) } as unknown as FileSystemDirectoryHandle
    spyOn(backend as any, 'getRoot').mockResolvedValue(root)
    await expect(backend.readBinaryBatch(['/draft.tex'])).rejects.toBe(failure)
  })

  test('does not retain a failed directory cache across batches', async () => {
    const backend = new OPFSBackend('synthetic-batch')
    let denied = true
    const failure = new DOMException('Access denied', 'NotAllowedError')
    const parent = { getFileHandle: async () => ({ getFile: async () => new File(['draft'], 'draft.tex') }) }
    const root = { getDirectoryHandle: async () => { if (denied) throw failure; return parent } } as unknown as FileSystemDirectoryHandle
    spyOn(backend as any, 'getRoot').mockResolvedValue(root)
    await expect(backend.readBinaryBatch(['/src/draft.tex'])).rejects.toBe(failure)
    denied = false
    expect(new TextDecoder().decode((await backend.readBinaryBatch(['/src/draft.tex'])).get('/src/draft.tex'))).toBe('draft')
  })
})
