// Orca Pulse sidebar panel. No build step: Orca erases the types and compiles the JSX.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Heading,
  IconButton,
  KeyValue,
  List,
  ListItem,
  Progress,
  read,
  Row,
  set,
  Spinner,
  Stack,
  Text,
  plugin,
  type PanelContext
} from 'orca'
import type { SnapshotResult } from './protocol'

const data = atom<SnapshotResult | null>(null)
const busy = atom(false)

const SPARK = '▁▂▃▄▅▆▇█'

function compact(value: number | null | undefined): string {
  const n = Number(value || 0)
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return String(Math.round(n))
}

function tps(value: number | null | undefined): string {
  const n = Number(value || 0)
  return n >= 100 ? String(Math.round(n)) : n.toFixed(1)
}

// TPS 是“最近一次响应”的端到端速度，不是实时流式速度。
// 超过这个时间没有新活动就不再把它当作当前值显示。
const TPS_FRESH_MS = 5 * 60 * 1000

function dayClock(at: number | null | undefined): string {
  if (!at) return ''
  const date = new Date(Number(at))
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const hm = date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit'
  })
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  return sameDay ? hm : `${date.getMonth() + 1}-${String(date.getDate()).padStart(2, '0')} ${hm}`
}

function tpsView(
  value: number | null | undefined,
  lastAt: number | null | undefined,
  active = false
): { text: string; note: string | null; idle: boolean } {
  const n = Number(value || 0)
  const at = Number(lastAt || 0)
  const fresh = active || (at > 0 && Date.now() - at <= TPS_FRESH_MS)
  if (fresh) return { text: tps(n), note: null, idle: false }
  return {
    text: '空闲',
    note: n > 0 ? `最近一次 ${tps(n)} tok/s${at ? `（${dayClock(at)}）` : ''}` : null,
    idle: true
  }
}

function money(value: number | null | undefined, digits = 2): string {
  return `¥${Number(value || 0).toFixed(digits)}`
}

function inDuration(seconds: number | null | undefined): string {
  const total = Math.max(0, Math.floor(Number(seconds || 0)))
  if (total >= 86400) return `${Math.floor(total / 86400)}天${Math.floor((total % 86400) / 3600)}时`
  if (total >= 3600) return `${Math.floor(total / 3600)}时${Math.floor((total % 3600) / 60)}分`
  if (total >= 60) return `${Math.floor(total / 60)}分`
  return `${total}秒`
}

function clock(at: number | null | undefined): string {
  if (!at) return '--:--'
  return new Date(at).toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Shanghai'
  })
}

function sparkline(samples: any[] | null | undefined, key = 'tps'): string {
  const values = (samples || [])
    .map((sample) => Number(sample?.[key] || 0))
    .filter((value) => Number.isFinite(value) && value > 0)
    .slice(-28)
  if (values.length < 2) return ''
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = max - min || 1
  return values
    .map((value) => SPARK[Math.min(7, Math.max(0, Math.round(((value - min) / span) * 7)))])
    .join('')
}

function quotaText(bucket: any): string {
  if (!bucket) return '—'
  if (bucket.disabled) return '未启用'
  return `${Number(bucket.remainingPct || 0).toFixed(1)}%`
}

function planName(plan: string | null | undefined): string {
  const key = String(plan || '').toLowerCase()
  const names: Record<string, string> = {
    free: 'Free',
    plus: 'Plus',
    pro: 'Pro',
    business: 'Business',
    team: 'Team',
    enterprise: 'Enterprise',
    edu: 'Edu'
  }
  return names[key] || plan || '—'
}

function maskEmail(email: string | null | undefined): string {
  if (!email) return ''
  const at = email.indexOf('@')
  if (at <= 0) return email
  const local = email.slice(0, at)
  return `${local.length <= 6 ? local : `${local.slice(0, 6)}…`}${email.slice(at)}`
}

// 额度窗口统一按“短窗口在上、长窗口在下”排列：5 小时 → 周 → 30 天。
function orderWindows(windows: any[] | null | undefined): any[] {
  return (windows || [])
    .filter(Boolean)
    .slice()
    .sort((a, b) => Number(a?.windowMinutes || 0) - Number(b?.windowMinutes || 0))
}

function dsState(ds: any): { label: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' } {
  if (ds?.status && ds.status.ok === false) return { label: '读取异常', tone: 'danger' }
  if (ds?.current?.state === 'generating') return { label: '生成中', tone: 'accent' }
  if (ds?.active) return { label: '在线', tone: 'success' }
  return { label: '空闲', tone: 'neutral' }
}

function agyState(agy: any): { label: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' } {
  if (agy?.status && agy.status.ok === false) return { label: '读取异常', tone: 'danger' }
  if (agy?.status?.quotaError) return { label: '配额异常', tone: 'warning' }
  if (agy?.active) return { label: '生成中', tone: 'accent' }
  const last = Number(agy?.lastAt || 0)
  if (last && Date.now() - last < 10 * 60 * 1000) return { label: '最近活跃', tone: 'success' }
  return { label: '配额在线', tone: 'accent' }
}

function codexState(codex: any): { label: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' } {
  if (codex?.status && codex.status.ok === false) return { label: '读取异常', tone: 'danger' }
  if (codex?.current?.state === 'working') return { label: '工作中', tone: 'accent' }
  if (Number(codex?.status?.sessions || 0) > 0) return { label: '在线', tone: 'success' }
  return { label: '无会话', tone: 'neutral' }
}

async function load(): Promise<void> {
  set(data, await plugin.request('pulse.snapshot'))
}

async function refresh(): Promise<void> {
  if (read(busy)) return
  set(busy, true)
  try {
    set(data, await plugin.request('pulse.refresh'))
  } finally {
    set(busy, false)
  }
}

async function start(): Promise<void> {
  if (read(busy)) return
  set(busy, true)
  try {
    set(data, await plugin.request('pulse.start'))
  } finally {
    set(busy, false)
  }
}

export function setup(ctx: PanelContext): void {
  let disposed = false
  void load()
  const timer = setInterval(() => {
    if (!disposed && !read(busy)) void load()
  }, 2000)
  ctx.subscriptions.push({
    dispose() {
      disposed = true
      clearInterval(timer)
    }
  })
}

function Quota({ bucket, label }: { bucket: any; label: string }) {
  const pct = Number(bucket?.remainingPct || 0)
  return (
    <Stack gap="xs">
      <Row justify="between">
        <Text size="xs" muted>
          {label}
        </Text>
        <Text size="xs" weight="medium">
          {quotaText(bucket)}
        </Text>
      </Row>
      <Progress label={label} labelHidden value={pct} />
      <Text size="xs" muted>
        {bucket?.disabled
          ? '当前模型组未启用'
          : `重置 ${bucket?.resetLabel || (bucket?.resetInSec != null ? inDuration(bucket.resetInSec) : '—')} · 已用 ${Number(bucket?.usedPct || 0).toFixed(1)}%`}
      </Text>
    </Stack>
  )
}

function EmptyActivity({ text }: { text: string }) {
  return (
    <Text size="xs" muted>
      {text}
    </Text>
  )
}

function ActivityCard(props: { title: string; items: any[]; kind: 'ds' | 'agy' | 'codex' }) {
  const { title, items, kind } = props
  return (
    <Card title={title}>
      {items.length ? (
        <List label={title}>
          {items.map((item: any) => {
            const label = kind === 'ds' ? 'DS' : kind === 'agy' ? 'AGY' : 'Codex'
            const detail =
              kind === 'ds'
                ? `${compact(item.output)} 输出 · ${money(item.costCny, 3)} · ${item.model || ''}`
                : kind === 'agy'
                  ? `${compact(item.output)} 输出 · 订阅额度 · ${item.model || ''}`
                  : `${compact(item.output)} 输出 · ${compact(item.total)} tokens · ${item.model || ''}`
            return (
              <ListItem
                key={`${kind}:${item.id || item.time}`}
                title={`${clock(item.time)}  ${label} · ${tps(item.tps)} tok/s`}
                description={detail}
              />
            )
          })}
        </List>
      ) : (
        <EmptyActivity text={kind === 'codex' ? '还没有 Codex 活动记录。' : '还没有活动记录。'} />
      )}
    </Card>
  )
}

export default function Panel() {
  const result = read(data)
  const working = read(busy)
  const snapshot: any = result?.ok ? result.snapshot : null
  const ds = snapshot?.ds || {}
  const agy = snapshot?.agy || {}
  const codex = snapshot?.codex || {}
  const today = ds.today || {}
  const agyToday = agy.today || {}
  const codexToday = codex.today || {}
  const primary = agy.quota?.primary || {}
  const quotaError = agy.quota?.error
  const codexQuota = codex.quota
  const codexWindows: any[] = orderWindows(
    codexQuota?.windows?.length
      ? codexQuota.windows
      : [codexQuota?.primary, codexQuota?.secondary].filter(Boolean)
  )
  const resetAvailable = Number(
    codexQuota?.resetCreditsDetail?.available_count
      ?? codexQuota?.resetCredits?.available_count
      ?? 0
  )
  const resetApplicable = Number(
    codexQuota?.resetCredits?.applicable_available_count ?? resetAvailable
  )
  const hasResetInfo = Boolean(codexQuota?.resetCredits || codexQuota?.resetCreditsDetail)
  const platformSpend = ds.balance?.spendToday || {}
  const dsBadge = dsState(ds)
  const agyBadge = agyState(agy)
  const codexBadge = codexState(codex)
  const dsRecent = (ds.recent || []).slice(0, 4)
  const agyRecent = (agy.recent || []).slice(0, 4)
  const codexRecent = (codex.recent || []).slice(0, 4)
  const dsTps = tpsView(ds.current?.tps ?? ds.tps, ds.lastAt, ds.current?.state === 'generating')
  const agyLastAt = Number(agy.current?.at ?? agy.lastAt ?? 0)
  const agyStepFresh = agyLastAt > 0 && Date.now() - agyLastAt <= TPS_FRESH_MS
  const agyTps = agy.active && !agyStepFresh
    ? {
        text: '生成中',
        note: Number(agy.current?.tps || 0) > 0
          ? `上一次 ${tps(agy.current?.tps)} tok/s${agyLastAt ? `（${dayClock(agyLastAt)}）` : ''}`
          : null,
        idle: true
      }
    : tpsView(agy.current?.tps ?? agy.tps, agyLastAt)
  const codexTps = tpsView(
    codex.current?.tps ?? codex.tps,
    codex.current?.lastAt,
    codex.current?.state === 'working'
  )
  const geminiWeb = snapshot?.geminiWeb || null
  const geminiWindows = orderWindows(geminiWeb?.windows)

  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>Orca Pulse</Heading>
          <Badge tone={result?.ok ? 'success' : result ? 'danger' : 'neutral'}>
            {result?.ok ? '实时' : result ? '离线' : '加载中'}
          </Badge>
        </Row>
        <IconButton
          icon="refresh"
          label="刷新"
          variant="ghost"
          disabled={working}
          onPress={() => void refresh()}
        />
      </Row>

      {!result ? (
        <Row gap="xs" align="center">
          <Spinner label="加载中" />
          <Text size="xs" muted>
            正在读取本地用量…
          </Text>
        </Row>
      ) : null}

      {result && !result.ok ? (
        <Callout tone="warning" title="本地服务未连接" icon="warning">
          <Stack gap="sm">
            <Text size="sm">{result.error}</Text>
            <Button size="sm" icon="play" onPress={() => void start()} disabled={working}>
              {working ? '启动中…' : '启动服务'}
            </Button>
          </Stack>
        </Callout>
      ) : null}

      {snapshot ? (
        <>
          <Card
            title="DS · DeepSeek Harness"
            description="本地 token 估算 · 附平台余额差"
          >
            <Stack gap="sm">
              <Row justify="between" align="end">
                <Row gap="xs" align="end">
                  <Heading level={1}>{dsTps.text}</Heading>
                  {dsTps.idle ? null : (
                    <Text size="xs" muted>
                      tok/s
                    </Text>
                  )}
                </Row>
                <Badge tone={dsBadge.tone}>{dsBadge.label}</Badge>
              </Row>
              {dsTps.note ? (
                <Text size="xs" muted>
                  {dsTps.note}
                </Text>
              ) : null}
              <Text size="xs" muted truncate>
                {ds.current?.model || ds.model || 'deepseek-flash'} · step {ds.current?.step ?? '—'}
                {ds.current?.elapsedMs ? ` · ${inDuration(ds.current.elapsedMs / 1000)}` : ''}
              </Text>
              <Text size="sm" tone="accent">
                {sparkline(ds.tpsSamples) || '等待更多采样…'}
              </Text>
              <KeyValue
                label="今日"
                items={[
                  { label: '本地花费', value: money(today.costCny, 3), tone: 'warning' },
                  { label: 'Tokens', value: compact(today.total), code: true },
                  { label: '余额', value: money(ds.balance?.cny), tone: ds.balance?.available ? 'success' : 'danger' }
                ]}
              />
              <Text size="xs" muted>
                {today.steps || 0} 步 · 缓存命中 {(Number(today.cacheHitRate || 0) * 100).toFixed(1)}% · 本地估算 {money(today.costCny, 3)}
              </Text>
              <Text size="xs" muted>
                平台余额差{' '}
                {platformSpend.available
                  ? `${money(platformSpend.cny, 3)}（采样 ${platformSpend.samples || 0} 次，含其他 Agent）`
                  : `采样中（已 ${platformSpend.samples || 0} 个样本）`}
              </Text>
            </Stack>
          </Card>

          <Card title="AGY · Antigravity" description="订阅额度 · 不计 token 费用">
            <Stack gap="sm">
              <Row justify="between" align="end">
                <Row gap="xs" align="end">
                  <Heading level={1}>{agyTps.text}</Heading>
                  {agyTps.idle ? null : (
                    <Text size="xs" muted>
                      tok/s
                    </Text>
                  )}
                </Row>
                <Badge tone={agyBadge.tone}>{agyBadge.label}</Badge>
              </Row>
              {agyTps.note ? (
                <Text size="xs" muted>
                  {agyTps.note}
                </Text>
              ) : null}
              <Text size="xs" muted truncate>
                {agy.current?.model || agy.model || 'gemini'} · step {agy.current?.step ?? '—'}
              </Text>
              <Text size="sm" tone="warning">
                {sparkline(agy.tpsSamples) || '等待更多采样…'}
              </Text>
              {quotaError ? (
                <Callout tone="warning" title="AGY 额度不可用" icon="warning">
                  <Stack gap="xs">
                    <Text size="sm">{quotaError}</Text>
                    <Text size="xs" muted>
                      请在终端运行 agy 重新登录，然后点右上角刷新。
                    </Text>
                  </Stack>
                </Callout>
              ) : (
                <>
                  {primary.fiveHour ? <Quota bucket={primary.fiveHour} label="5 小时额度" /> : null}
                  {primary.weekly ? <Quota bucket={primary.weekly} label="周额度" /> : null}
                  {!primary.weekly && !primary.fiveHour ? (
                    <Text size="xs" muted>
                      额度数据暂不可用，请稍后刷新。
                    </Text>
                  ) : null}
                </>
              )}
              <Text size="xs" muted>
                今日 {agyToday.steps || 0} 次 · {compact(agyToday.total)} tokens · 缓存 {compact(agyToday.cacheRead)}
              </Text>
            </Stack>
          </Card>

          <Card title="Gemini · Web" description="网页端额度 · 调试版 Chrome">
            <Stack gap="sm">
              {geminiWeb?.ok ? (
                <>
                  <Row justify="between" align="end">
                    <Text size="sm" weight="medium">
                      计划 {geminiWeb.plan || '—'}
                    </Text>
                    <Badge tone={geminiWeb.stale ? 'warning' : 'success'}>
                      {geminiWeb.stale ? '缓存' : '已连接'}
                    </Badge>
                  </Row>
                  {geminiWeb.email ? (
                    <Text size="xs" muted truncate>
                      账号 {maskEmail(geminiWeb.email)}
                    </Text>
                  ) : null}
                  {geminiWindows.length ? (
                    <Stack gap="xs">
                      {geminiWindows.map((bucket: any) => (
                        <Quota
                          key={`${bucket?.label || 'quota'}:${bucket?.windowMinutes || 0}`}
                          bucket={bucket}
                          label={bucket?.label || '额度'}
                        />
                      ))}
                    </Stack>
                  ) : (
                    <Text size="xs" muted>
                      没有解析到额度窗口。
                    </Text>
                  )}
                  <Text size="xs" muted>
                    网页端读取 · 更新 {clock(geminiWeb.fetchedAt)}
                  </Text>
                </>
              ) : (
                <Callout tone="warning" title="Gemini 网页端未连接" icon="warning">
                  <Stack gap="xs">
                    <Text size="sm">
                      {snapshot?.geminiWebError || '需要调试版 Chrome（9222）在运行。'}
                    </Text>
                    <Text size="xs" muted>
                      先运行 gemlatch 的 start-delegate.bat，再点右上角刷新。
                    </Text>
                  </Stack>
                </Callout>
              )}
            </Stack>
          </Card>

          <Card title="Codex · OpenAI" description="订阅额度 · 按 token 统计">
            <Stack gap="sm">
              <Row justify="between" align="end">
                <Row gap="xs" align="end">
                  <Heading level={1}>{codexTps.text}</Heading>
                  {codexTps.idle ? null : (
                    <Text size="xs" muted>
                      tok/s
                    </Text>
                  )}
                </Row>
                <Badge tone={codexBadge.tone}>{codexBadge.label}</Badge>
              </Row>
              {codexTps.note ? (
                <Text size="xs" muted>
                  {codexTps.note}
                </Text>
              ) : null}
              <Text size="xs" muted truncate>
                {codex.current?.model || codex.model || 'codex'} · resp {codex.current?.step ?? '—'}
              </Text>
              <Text size="sm" tone="success">
                {sparkline(codex.tpsSamples) || '等待更多采样…'}
              </Text>
              <KeyValue
                label="今日"
                items={[
                  { label: 'Tokens', value: compact(codexToday.total), code: true },
                  { label: '输出', value: compact(codexToday.output) },
                  { label: '缓存', value: compact(codexToday.cacheRead) }
                ]}
              />
              {codexWindows.length ? (
                <Stack gap="xs">
                  {codexWindows.map((bucket: any) => (
                    <Quota
                      key={`${bucket?.label || 'quota'}:${bucket?.windowMinutes || 0}`}
                      bucket={bucket}
                      label={bucket?.label || '额度'}
                    />
                  ))}
                </Stack>
              ) : (
                <Text size="xs" muted>
                  {codexQuota?.error || '还没有 Codex 额度快照。'}
                </Text>
              )}
              {hasResetInfo ? (
                resetAvailable > 0 ? (
                  <Text size="xs" tone="success">
                    Banked Reset（额度重置）：{resetAvailable} 次可用
                    {resetApplicable !== resetAvailable ? `，当前窗口可用 ${resetApplicable} 次` : ''}
                  </Text>
                ) : (
                  <Text size="xs" muted>
                    Banked Reset（额度重置）：0 次可用
                  </Text>
                )
              ) : null}
              {codexQuota?.ok ? (
                <Text size="xs" muted>
                  计划 {planName(codexQuota.planType)} ·{' '}
                  {codexQuota.source === 'live'
                    ? `实时额度 ${clock(codexQuota.fetchedAt)}`
                    : '来自最近一次 Codex 运行'}
                </Text>
              ) : null}
              {codexQuota?.email ? (
                <Text size="xs" muted truncate>
                  账号 {maskEmail(codexQuota.email)}
                </Text>
              ) : null}
              {codexQuota?.ok && codexQuota.planType === 'free' ? (
                <Text size="xs" muted>
                  当前为 Free 计划：只有 30 天额度；升级 Plus 后会显示 5 小时与周额度。
                </Text>
              ) : null}
              {codex.quotaError && codexWindows.length ? (
                <Text size="xs" tone="warning">
                  额度刷新失败：{codex.quotaError}（显示上次成功数据）
                </Text>
              ) : null}
              <Text size="xs" muted>
                {codexToday.steps || 0} 次 · 缓存命中{' '}
                {(Number(codexToday.cacheHitRate || 0) * 100).toFixed(1)}%
              </Text>
            </Stack>
          </Card>

          <ActivityCard title="DS 最近活动" items={dsRecent} kind="ds" />
          <ActivityCard title="AGY 最近活动" items={agyRecent} kind="agy" />
          <ActivityCard title="Codex 最近活动" items={codexRecent} kind="codex" />

          <Row justify="between" align="center">
            <Text size="xs" muted>
              更新于 {clock(snapshot.generatedAt)}
            </Text>
            <Text size="xs" muted>
              本地采集 · 2s
            </Text>
          </Row>
        </>
      ) : null}
    </Stack>
  )
}
