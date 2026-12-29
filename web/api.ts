import type {
  PastSession,
  PermissionModeOption,
  RepoInfo,
  SlashCommandInfo,
  TabInfo,
  TreeEntry,
} from '../shared/protocol'

async function fetchJson<T>(url: string, init: RequestInit): Promise<T> {
  const res = await fetch(url, init)
  const data = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(data.error ?? `${res.status} ${res.statusText}`)
  return data
}

function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  return fetchJson<T>(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

// ファイルツリーにドロップした項目。path はドロップした位置からの相対パス（区切りは /）、フォルダなら file は null
export interface UploadEntry {
  path: string
  file: File | null
}

async function uploadEntry(uploadId: string, entry: UploadEntry): Promise<void> {
  const params = new URLSearchParams({ path: entry.path, kind: entry.file ? 'file' : 'dir' })
  if (entry.file) params.set('mtime', String(entry.file.lastModified))
  try {
    await fetchJson(`/api/uploads/${uploadId}?${params.toString()}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: entry.file ?? undefined,
    })
  } catch (error) {
    // ファイルを読めなかったときは fetch が理由のわからないエラーになるので、どのファイルかを添える
    throw new Error(`「${entry.path}」をコピーできませんでした: ${(error as Error).message}`)
  }
}

export const api = {
  repos: () => request<{ root: string; repos: RepoInfo[] }>('GET', '/api/repos'),
  tree: (repo: string, path: string) =>
    request<{ entries: TreeEntry[] }>(
      'GET',
      `/api/tree?${new URLSearchParams({ repo, path }).toString()}`
    ).then((r) => r.entries),
  openFile: (repo: string, path: string) =>
    request<{ ok: true; revealed: boolean }>('POST', '/api/files/open', { repo, path }),
  trashFile: (repo: string, path: string) =>
    request<{ ok: true }>('POST', '/api/files/trash', { repo, path }),
  // ドロップしたファイルのコピー。開始 → 中身を書き込む → 完了（または中止）の順に呼ぶ
  startUpload: (repo: string, dir: string, names: string[]) =>
    request<{ uploadId: string; existing: string[] }>('POST', '/api/uploads', {
      repo,
      dir,
      names,
    }),
  uploadEntry,
  finishUpload: (uploadId: string, overwrite: boolean) =>
    request<{ ok: true }>('POST', `/api/uploads/${uploadId}/finish`, { overwrite }),
  cancelUpload: (uploadId: string) => request<{ ok: true }>('DELETE', `/api/uploads/${uploadId}`),
  imageUrl: (tabId: string, imageId: string) =>
    `/api/tabs/${encodeURIComponent(tabId)}/images/${encodeURIComponent(imageId)}`,
  commands: (repo: string) =>
    request<{ commands: SlashCommandInfo[] }>(
      'GET',
      `/api/commands?${new URLSearchParams({ repo }).toString()}`
    ).then((r) => r.commands),
  sessions: (repo: string) =>
    request<{ sessions: PastSession[] }>(
      'GET',
      `/api/sessions?${new URLSearchParams({ repo }).toString()}`
    ).then((r) => r.sessions),
  createTab: (body: { repo: string; sessionId?: string; permissionMode?: PermissionModeOption }) =>
    request<{ tab: TabInfo }>('POST', '/api/tabs', body).then((r) => r.tab),
  updateTab: (
    id: string,
    body: Partial<{ repo: string; title: string; permissionMode: PermissionModeOption }>
  ) => request<{ tab: TabInfo }>('PATCH', `/api/tabs/${id}`, body).then((r) => r.tab),
  closeTab: (id: string) => request<{ ok: true }>('DELETE', `/api/tabs/${id}`),
  reorderTabs: (ids: string[]) => request<{ ok: true }>('PUT', '/api/tabs/order', { ids }),
}
