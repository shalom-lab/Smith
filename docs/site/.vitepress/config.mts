import { defineConfig } from 'vitepress'

export default defineConfig({
  lang: 'zh-CN',
  title: 'Smith 内核',
  description: 'Smith Agent 内核的运行流程、模块与 TypeScript 接口',
  base: '/Smith/',
  themeConfig: {
    nav: [
      { text: '架构', link: '/' },
      { text: '接口索引', link: '/interfaces' },
      { text: '在线工作台', link: 'https://shalom-lab.github.io/smith-web/' }
    ],
    sidebar: [
      { text: '内核架构', items: [
        { text: '总览', link: '/' },
        { text: '宿主接入', link: '/host' },
        { text: '任务执行', link: '/runtime' },
        { text: '源码模块地图', link: '/module-map' },
        { text: '会话与持久化', link: '/sessions' },
        { text: '模型与上下文', link: '/models' },
        { text: '工具与权限', link: '/tools' },
        { text: '项目与工作区', link: '/workspace' }
      ] },
      { text: '接入实作', items: [
        { text: '给工具接入审批', link: '/approval-walkthrough' },
        { text: '刷新与中断恢复', link: '/recovery' }
      ] },
      { text: '参考', items: [
        { text: '接口索引', link: '/interfaces' },
        { text: '内部协作接口', link: '/internals' },
        { text: '多 Agent 与 Worker', link: '/orchestration' }
      ] }
    ],
    outline: { label: '本页内容', level: [2, 3] },
    docFooter: { prev: '上一页', next: '下一页' },
    sidebarMenuLabel: '文档目录',
    returnToTopLabel: '返回顶部',
    search: { provider: 'local' },
    socialLinks: [{ icon: 'github', link: 'https://github.com/shalom-lab/Smith' }]
  }
})
