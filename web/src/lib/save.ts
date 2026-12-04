/** Hand the viewer a file: the artifact runtime's downloads capability where there is one, else a plain link. */
type Downloads = { save: (x: { filename: string; data: string }) => Promise<unknown> }

export async function saveFile(filename: string, data: string, type = 'application/octet-stream'): Promise<boolean> {
  const rt = (window as unknown as { claude?: { use: (n: string) => Promise<unknown> } }).claude
  if (rt?.use) {
    try {
      const dl = (await rt.use('downloads')) as Downloads | null
      if (dl) { await dl.save({ filename, data }); return true }
    } catch (e) {
      // declined by the viewer: nothing more to do
      if ((e as { code?: string })?.code) return false
    }
  }
  const url = URL.createObjectURL(new Blob([data], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
  return true
}
