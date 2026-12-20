import assert from 'node:assert/strict'
import { z } from 'zod'
import { Smith, TOOL_ERRORS, defineTool, failure, success } from 'smith-agent-harness'

// #region model
const binding = {
  model: { providerId: 'local', modelId: 'demo' },
  capabilities: { tools: true, vision: false },
  budget: { window: 32000, reserve: 256, count: r => JSON.stringify(r).length },
  adapter: {
    async generate({ messages }) {
      const last = messages.at(-1)
      if (last?.role === 'tool') {
        return success({ role: 'assistant', content: last.result.ok ? '已改名' : '未改名' })
      }
      return success({ role: 'assistant', content: '', calls: [
        { id: 'rename-1', name: 'rename_draft', args: { title: '周报' } }
      ] })
    }
  }
}
// #endregion model

// #region guard
const smith = new Smith({ currentModel: () => binding })
let title = '草稿'
let version = 1
const registered = smith.registry.registerGroup({ tools: [defineTool({
  name: 'rename_draft', description: '修改草稿标题', idempotent: true,
  inputSchema: z.strictObject({ title: z.string().min(1) }),
  async prepare(args) {
    return success({ preview: title + ' → ' + args.title, preconditionToken: String(version) })
  },
  async executeApproved(args, token) {
    if (token !== String(version)) return failure('标题已变化', TOOL_ERRORS.stalePreview)
    title = args.title
    version++
    return success(title)
  }
})] })
assert.ok(registered.ok, registered.msg)
// #endregion guard

// #region host
const tools = smith.registry.access({ tools: { rename_draft: { visibility: 'resident', permission: 'ask' } } })
assert.ok(tools.ok, tools.msg)
const chat = smith.open({ sessionId: 'walkthrough', systemPrompt: '协助用户修改标题。', tools: tools.data })
const waiting = await chat.send('把草稿改名为周报')
assert.ok(waiting.ok, waiting.msg)
assert.equal(waiting.data.status, 'suspended')
assert.equal(waiting.data.suspension.reason, 'approval')
assert.equal(title, '草稿')
console.log('首次审批：' + waiting.data.suspension.preview)

// 模拟另一位编辑者在用户确认之前保存了新标题。
title = '会议记录'
version++
const { callId } = waiting.data.suspension
const renewed = await chat.command({ kind: 'approve', callId })
assert.ok(renewed.ok, renewed.msg)
assert.equal(renewed.data.status, 'suspended')
assert.equal(renewed.data.suspension.callId, callId)
assert.equal(title, '会议记录')
console.log('重新审批：' + renewed.data.suspension.preview)

const finished = await chat.command({ kind: 'approve', callId })
assert.ok(finished.ok, finished.msg)
assert.equal(finished.data.status, 'done')
assert.equal(finished.data.text, '已改名')
assert.equal(title, '周报')
assert.equal(version, 3)
console.log('最终标题：' + title)
smith.close()
// #endregion host
