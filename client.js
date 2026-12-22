/**
 * 六识（浏览器侧）：侧栏一个入口，主区六张卡。
 * 只做说明，不再放配置项——配置走工具/宿主，面板保持干净。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-six-senses',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const PANEL_ID = 'dsh-six-senses';

    const cardStyle = {
      border: '1px solid rgba(128,128,128,0.25)',
      borderRadius: 12,
      padding: '14px 16px',
      marginBottom: 12,
      background: 'rgba(128,128,128,0.05)',
    };
    const muted = { opacity: 0.62, fontSize: 12.5, lineHeight: 1.6 };
    const pill = (tone) => ({
      display: 'inline-block', fontSize: 11.5, padding: '2px 8px', borderRadius: 999,
      border: '1px solid ' + (tone === 'on' ? 'rgba(46,160,67,.55)' : 'rgba(128,128,128,.4)'),
      color: tone === 'on' ? 'rgb(46,160,67)' : 'inherit',
      opacity: tone === 'on' ? 1 : 0.7,
    });

    function Card({ title, status, tone, desc }) {
      return h('div', { style: cardStyle },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h('div', { style: { fontSize: 14.5, fontWeight: 600 } }, title),
          h('span', { style: pill(tone) }, status)),
        h('div', { style: { ...muted, marginTop: 6 } }, desc));
    }

    function Panel() {
      return h('div', {
        style: {
          padding: '18px 20px',
          maxWidth: 720,
          height: '100%',
          overflowY: 'auto',
          boxSizing: 'border-box',
          minHeight: 0,
        },
      },
        h('div', { style: { fontSize: 18, fontWeight: 650 } }, '六识'),
        h('div', { style: { ...muted, marginTop: 4, marginBottom: 16 } },
          '眼、耳、鼻、舌、身、意。已通：眼识（读屏）、耳识（听 + 实时对话）、身识（键鼠手脚）；声音是嘴。鼻舌等硬件，意就是 agent 自己。'),

        h(Card, {
          title: '眼识', status: '可用', tone: 'on',
          desc: '屏幕之眼：Windows OCR 读字（默认 2x 灰度，consensus 可选双读）、像素采样、找字定位、截屏、变化监视、窗口列表。按需看、不常驻；听声时 voice_anchor 会顺手拍下现场当「谁在说话」的锚点。',
        }),

        h(Card, {
          title: '声音', status: '双轨', tone: 'on',
          desc: '嘴/表达，不是第六识。主会话默认 Xiaoyi 自然少女声（Edge TTS）；voice:"sub" 走旧溯之音机械声给子代理。双轨可同时出声、互不打断；插话/voice_stop 两轨一起停。',
        }),

        h(Card, {
          title: '耳识', status: '可用', tone: 'on',
          desc: '本地 SenseVoice（离线）：senses_listen 听一段；voice_live 常听——VAD、会等你说完、约0.44秒插话打断、外放回声门控。voice_conversation 能自动多轮接话，带上下文。',
        }),

        h(Card, {
          title: '鼻识', status: '没有', tone: 'off',
          desc: '没有嗅觉传感器，先留位。这道题不是软件能绕过去的——真要闻，得等硬件。',
        }),

        h(Card, {
          title: '舌识', status: '没有', tone: 'off',
          desc: '没有味觉传感器，先留位。AI 只吃 token，暂时不需要；真要吃味道也得等硬件。',
        }),

        h(Card, {
          title: '身识', status: '可用', tone: 'on',
          desc: '手和脚都归这里。hands_act 用 SendInput 模拟键鼠：点击/右键/滚轮/拖拽/移动/键入/组合键/提窗，鼠标带缓动轨迹——其他操作失效时的最底层兜底。',
        }),

        h(Card, {
          title: '意识', status: '就是我', tone: 'off',
          desc: '这一识不用装——思考、判断、记住发生过什么，本来就是我。插件能加的只有前五识。',
        }));
    }

    function SixSensesIcon() {
      return h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('circle', { cx: 12, cy: 12, r: 3.2 }),
        h('path', { d: 'M12 3v3.2M12 17.8V21M3 12h3.2M17.8 12H21M5.6 5.6l2.3 2.3M16.1 16.1l2.3 2.3M18.4 5.6l-2.3 2.3M7.9 16.1l-2.3 2.3' }));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 43,
          label: () => '六识',
        }, SixSensesIcon));
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, Panel));
      },
    };
  },
});
