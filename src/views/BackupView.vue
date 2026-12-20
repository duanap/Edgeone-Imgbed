<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { Archive, RefreshCw } from 'lucide-vue-next'
import AppShell from '@/components/layout/AppShell.vue'
import api from '@/utils/axios'

type Mode = 'auto' | 'primary' | 'backup'
type Counts = { total: number; confirmed: number; pending: number; deleted: number }
type JobKind = 'sync' | 'verify'
type Job = { kind: JobKind; state: 'queued' | 'running' | 'done' | 'failed'; issues?: number }
type State = Counts & { mode: Mode; configured: boolean; fixedMode: boolean; workerOnline: boolean; job: Job | null }
const jobLabel = { sync: '同步批次', verify: '完整性检查' }
const jobState = { queued: '等待服务器领取', running: '服务器正在执行', done: '已完成', failed: '有待处理的问题' }
type Page = State & { next?: string; complete: boolean }
const route = '/image-records?backup-admin=1'
const state = ref<State | null>(null)
const busy = ref(false)
const problem = ref('')
const mode = ref<Mode>('auto')
const options: { value: Mode; label: string }[] = [
  { value: 'auto', label: '自动切换' },
  { value: 'primary', label: '只读 CNB 主源' },
  { value: 'backup', label: '只读已核验副本' },
]
async function refresh() {
  busy.value = true
  state.value = null
  problem.value = ''
  try {
    let cursor = ''
    const seen = new Set<string>()
    const totals: Counts = { total: 0, pending: 0, confirmed: 0, deleted: 0 }
    for (let page = 0; page < 40; page++) {
      const { data } = await api.get<{ code: number; data: Page }>(route, {
        baseURL: '', params: { cursor },
      })
      if (data.code !== 0 || !data.data) throw new Error()
      const status = data.data
      for (const field of ['total', 'pending', 'confirmed', 'deleted'] as const) totals[field] += status[field]
      if (status.complete) {
        state.value = { ...status, ...totals }
        mode.value = status.mode
        return
      }
      if (!status.next || seen.has(status.next)) break
      cursor = status.next
      seen.add(cursor)
    }
    problem.value = '清单未完整读取，请重试；未将部分统计显示为全部数据。'
  } catch {
    problem.value = '无法读取备份状态。请先登录管理员账户，并检查服务端配置。'
  } finally { busy.value = false }
}
async function save() {
  if (busy.value || !state.value || mode.value === state.value.mode) return
  busy.value = true
  problem.value = ''
  try {
    const { data } = await api.put(route, { mode: mode.value }, { baseURL: '' })
    if (data.code !== 0) throw new Error()
    await refresh()
  } catch {
    problem.value = '读取策略未更新。请检查权限和备用源配置。'
  } finally { busy.value = false }
}
async function sendJob(kind: JobKind) {
  if (busy.value || !state.value?.workerOnline) return
  busy.value = true
  problem.value = ''
  try {
    await api.post(route, null, { baseURL: '', params: { job: kind } })
    await refresh()
  } catch {
    problem.value = '未提交：工作器不可用，或已有未结束的作业。'
  } finally { busy.value = false }
}
async function exportMetadata() {
  if (busy.value) return
  busy.value = true
  problem.value = ''
  try {
    let cursor = ''
    const seen = new Set<string>()
    const records: unknown[] = []
    for (let page = 0; page < 400; page++) {
      const { data } = await api.get<{ code: number; data: { records: unknown[]; complete: boolean; next?: string } }>(
        route, { baseURL: '', params: { cursor, export: '1' } },
      )
      if (data.code !== 0 || !Array.isArray(data.data?.records)) break
      records.push(...data.data.records)
      if (data.data.complete) {
        const blob = new Blob([JSON.stringify({ version: 1, records }, null, 2)], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.download = 'imgbed-managed-metadata.json'
        link.click()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
        return
      }
      if (!data.data.next || seen.has(data.data.next)) break
      cursor = data.data.next
      seen.add(cursor)
    }
    throw new Error('incomplete export')
  } catch {
    problem.value = '未能完整导出登记数据，未生成部分文件。'
  } finally { busy.value = false }
}
onMounted(refresh)
</script>

<template>
  <AppShell>
    <section class="mx-auto max-w-4xl space-y-4 p-4 md:p-8">
      <header class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 class="flex items-center gap-2 text-2xl font-semibold">
            <Archive aria-hidden="true" /> 备份与容灾
          </h1>
          <p class="mt-1 text-sm opacity-70">只统计服务器已登记的永久链接版本。</p>
        </div>
        <button type="button" :disabled="busy" class="flex min-h-11 items-center gap-2 rounded-lg border px-3" @click="refresh">
          <RefreshCw class="size-4" aria-hidden="true" /> 刷新状态
        </button>
      </header>
      <p v-if="problem" role="status" class="rounded-lg border p-3 text-sm">{{ problem }}</p>
      <p v-else-if="!state && busy" role="status" class="p-2 text-sm">读取备份状态中…</p>
      <template v-if="state">
        <dl class="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <div v-for="item in [{ label: '有效版本', count: state.total }, { label: '已核验副本', count: state.confirmed }, { label: '等待副本', count: state.pending }, { label: '已删除版本', count: state.deleted }]" :key="item.label" class="rounded-xl border p-3">
            <dt class="text-sm opacity-70">{{ item.label }}</dt>
            <dd class="text-xl font-semibold tabular-nums">{{ item.count }}</dd>
          </div>
        </dl>
        <form class="space-y-3 rounded-xl border p-4" @submit.prevent="save">
          <h2 class="font-semibold">图片读取策略</h2>
          <p class="text-sm opacity-70">
            {{ state.configured ? '已配置备用源；副本是否可用以核验结果为准。' : '尚未配置备用源。' }}
          </p>
          <fieldset class="grid gap-2 sm:grid-cols-3" :disabled="busy || state.fixedMode">
            <label v-for="option in options" :key="option.value" class="flex min-h-11 items-center gap-2 rounded-lg border px-3">
              <input v-model="mode" type="radio" name="read-mode" :value="option.value" :disabled="option.value === 'backup' && !state.configured" />
              {{ option.label }}
            </label>
          </fieldset>
          <p v-if="state.fixedMode" class="text-sm opacity-70">生效策略已由部署环境锁定。</p>
          <button type="submit" class="min-h-11 rounded-lg border px-3" :disabled="busy || state.fixedMode || mode === state.mode">应用策略</button>
        </form>
        <section class="space-y-3 rounded-xl border p-4">
          <h2 class="font-semibold">备份操作</h2>
          <p v-if="!state.workerOnline" class="text-sm">工作器未配置或近期未连接，不能提交作业。</p>
          <p v-if="state.job" role="status" class="text-sm">
            {{ jobLabel[state.job.kind] }}：{{ jobState[state.job.state] }}
            <span v-if="state.job.issues">（{{ state.job.issues }} 项异常）</span>
          </p>
          <div class="flex flex-wrap gap-2">
            <button type="button" :disabled="busy || !state.workerOnline || state.job?.state === 'queued' || state.job?.state === 'running'"
              class="min-h-11 rounded-lg border px-3 disabled:opacity-50" @click="sendJob('sync')">请求同步</button>
            <button type="button" :disabled="busy || !state.workerOnline || state.job?.state === 'queued' || state.job?.state === 'running'"
              class="min-h-11 rounded-lg border px-3 disabled:opacity-50" @click="sendJob('verify')">检查完整性</button>
            <button type="button" :disabled="busy" class="min-h-11 rounded-lg border px-3" @click="exportMetadata">导出永久链接元数据</button>
          </div>
        </section>
        <details class='rounded-xl border p-4'>
          <summary class='cursor-pointer font-semibold'>备份与恢复操作说明</summary>
          <p class='mt-2 text-sm'>从已授权的备用服务器运行同步或校验；网页不会直接执行主机命令。</p>
          <p class='mt-2 text-sm'>单文件用备份工具的 extract 恢复到新路径，先校验；索引丢失时从快照生成恢复计划，保留删除标记，审阅后再导入隔离环境。</p>
        </details>
      </template>
    </section>
  </AppShell>
</template>
