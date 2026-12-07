/**
 * 六识（浏览器侧）：侧栏一个入口，主区六张卡。
 *
 * 眼识 / 耳识 / 鼻识 / 舌识 / 身识 / 意识。能按的只有耳识和眼识的说明；
 * 鼻、舌没有传感器，身识等手脚，意识就是我自己——都如实写，不假装有。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-six-senses',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useRef } = React;

    const PANEL_ID = 'dsh-six-senses';
    const API = '/dsh-six-senses';

    const cardStyle = {
      border: '1px solid rgba(128,128,128,0.25)',
      borderRadius: 12,
      padding: '14px 16px',
      marginBottom: 12,
      background: 'rgba(128,128,128,0.05)',
    };
    const rowStyle = { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginTop: 10 };
    const muted = { opacity: 0.62, fontSize: 12.5, lineHeight: 1.6 };
    const labelStyle = { fontSize: 12.5, opacity: 0.75, minWidth: 48 };
    const btn = {
      border: '1px solid rgba(128,128,128,0.35)', borderRadius: 8, padding: '5px 12px',
      background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 13,
    };
    const pill = (tone) => ({
      display: 'inline-block', fontSize: 11.5, padding: '2px 8px', borderRadius: 999,
      border: '1px solid ' + (tone === 'on' ? 'rgba(46,160,67,.55)' : 'rgba(128,128,128,.4)'),
      color: tone === 'on' ? 'rgb(46,160,67)' : 'inherit',
      opacity: tone === 'on' ? 1 : 0.7,
    });

    function Card({ title, status, tone, desc, children }) {
      return h('div', { style: cardStyle },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h('div', { style: { fontSize: 14.5, fontWeight: 600 } }, title),
          h('span', { style: pill(tone) }, status)),
        h('div', { style: { ...muted, marginTop: 6 } }, desc),
        children
          ? h('div', { style: { marginTop: 10, display: 'flex', flexDirection: 'column', gap: 10 } }, children)
          : null);
    }

    /**
     * 滑块：拖动时只改本地值，停手 250 ms 才发请求。
     * 之前是每动一格发一次请求、等回来再刷新，所以又卡又跳。
     */
    function Slider({ label, min, max, step, value, unit, onCommit, format }) {
      const [local, setLocal] = useState(value);
      const timer = useRef(null);
      useEffect(() => { setLocal(value); }, [value]);
      const change = (next) => {
        setLocal(next);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => onCommit(next), 250);
      };
      return h('div', { style: rowStyle },
        h('span', { style: labelStyle }, label),
        h('input', {
          type: 'range', min, max, step, value: local,
          onChange: (ev) => change(Number(ev.target.value)),
          style: { width: 130 },
        }),
        h('span', { style: { ...muted, minWidth: 56 } },
          (format ? format(local) : String(local)) + (unit || '')));
    }

    function Panel() {
      const [state, setState] = useState(null);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState(false);
      const [heard, setHeard] = useState('');
      const [listening, setListening] = useState(false);

      const load = useCallback(async () => {
        try {
          const res = await fetch(API);
          const data = await res.json();
          if (!data.ok) throw new Error(data.error || '读取失败');
          setState(data);
          // 以服务端为准：监听到底开没开，按钮不能自己猜
          if (typeof data.monitoring === 'boolean') setMonitoring(data.monitoring);
          setError('');
        } catch (e) {
          setError(String(e && e.message ? e.message : e));
        }
      }, []);

      useEffect(() => { load(); }, [load]);

      // 离开面板时把监听关掉：否则麦克风还在往耳机里送，人却看不见按钮
      useEffect(() => () => {
        fetch(API, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'monitor', on: false }),
        }).catch(() => {});
      }, []);

      // 侧车刚被拉起时设备列表还没准备好，过两秒再取一次，别让下拉是空的
      useEffect(() => {
        if (state && state.devices) return undefined;
        const timer = setTimeout(load, 2500);
        return () => clearTimeout(timer);
      }, [state, load]);

      const post = useCallback(async (body) => {
        // 保存参数不锁界面：拖滑块时不该整页变灰
        const quiet = body && body.action === 'settings';
        if (!quiet) setBusy(true);
        try {
          const res = await fetch(API, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          const data = await res.json();
          if (!data.ok) throw new Error(data.error || '执行失败');
          if (data.settings) setState((s) => (s ? { ...s, settings: data.settings } : s));
          setError('');
          return data;
        } catch (e) {
          setError(String(e && e.message ? e.message : e));
          return null;
        } finally {
          if (!quiet) setBusy(false);
        }
      }, []);

      const listen = useCallback(async () => {
        setListening(true);
        setHeard('正在听……');
        const data = await post({ action: 'listen', seconds: 6 });
        if (!data) {
          setHeard('没听成，看上面的报错。');
        } else {
          const text = (data.heard && data.heard.text) || '';
          setHeard(text ? '听到：' + text : '（没听到说话）');
        }
        setListening(false);
      }, [post]);

      const settings = (state && state.settings) || { rate: 0, voice: '' };
      const voices = (state && state.voices) || [];
      const edgeVoices = (state && state.edgeVoices) || [];
      const isEdge = (settings.engine || 'sapi') === 'edge';

      const engineSelect = h('select', {
        value: settings.engine || 'sapi',
        onChange: (ev) => post({ action: 'settings', engine: ev.target.value }),
        style: { ...btn, padding: '5px 8px' },
      },
      h('option', { value: 'sapi' }, '系统语音（离线）'),
      h('option', { value: 'edge' }, '网络音色（在线）'));

      const voiceSelect = isEdge
        ? h('select', {
          value: settings.edgeVoice || 'zh-CN-XiaoxiaoNeural',
          onChange: (ev) => post({ action: 'settings', edgeVoice: ev.target.value }),
          style: { ...btn, padding: '5px 8px', maxWidth: 240 },
        },
        edgeVoices.length
          ? edgeVoices.map((v) => h('option', { key: v.name, value: v.name },
            v.name.replace('Neural', '') + (v.gender === 'Male' ? '（男）' : '（女）')))
          : h('option', { value: 'zh-CN-XiaoxiaoNeural' }, 'zh-CN-XiaoxiaoNeural（需联网加载列表）'))
        : h('select', {
          value: settings.voice,
          onChange: (ev) => post({ action: 'settings', voice: ev.target.value }),
          style: { ...btn, padding: '5px 8px' },
        },
        h('option', { value: '' }, '系统默认'),
        voices.map((v) => h('option', { key: v.name, value: v.name }, v.name + '（' + v.culture + '）')));

      const [monitoring, setMonitoring] = useState(false);
      const previewRef = useRef(null);

      // 试听：宿主合成，浏览器播放。音量在播放端调，改音量不用重新合成
      const preview = useCallback(async () => {
        const data = await post({ action: 'preview' });
        if (!data) return;
        if (data.audio) {
          try {
            if (previewRef.current) previewRef.current.pause();
            const audio = new Audio('data:' + (data.mime || 'audio/mpeg') + ';base64,' + data.audio);
            audio.volume = Math.min(1, Math.max(0, (settings.volume ?? 100) / 100));
            previewRef.current = audio;
            audio.play().catch(() => {});
          } catch (error) {
            setError('播放失败：' + (error && error.message ? error.message : error));
          }
        }
      }, [post, settings.volume]);

      // 音量实时生效：正在播的那句也要跟着变，不用等下一句
      useEffect(() => {
        const audio = previewRef.current;
        if (audio) audio.volume = Math.min(1, Math.max(0, (settings.volume ?? 100) / 100));
      }, [settings.volume]);

      const stopSpeaking = useCallback(() => {        if (previewRef.current) {
          previewRef.current.pause();
          previewRef.current = null;
        }
        post({ action: 'stop' });
      }, [post]);

      const toggleMonitor = useCallback(async () => {
        const data = await post({ action: 'monitor', on: !monitoring });
        if (data && data.ok) {
          setMonitoring(Boolean(data.monitoring));
          if (!data.monitoring && data.error) setError('监听失败：' + data.error);
        } else if (data) {
          setError('监听失败：' + (data.error || '未知原因'));
        }
      }, [monitoring, post]);

      // 眼识：默认不抓屏，开了才动，到点自动停。状态一律以服务端为准。
      const [eyeSeconds, setEyeSeconds] = useState(15);
      const eyeRunning = Boolean(state && state.eye && state.eye.running);
      const toggleEye = useCallback(async () => {
        const data = await post({ action: eyeRunning ? 'eye-stop' : 'eye-start', seconds: eyeSeconds, fps: 3 });
        if (data && data.ok) load();
      }, [eyeRunning, eyeSeconds, post, load]);
      useEffect(() => {
        if (!eyeRunning) return undefined;
        const timer = setInterval(load, 2000);
        return () => clearInterval(timer);
      }, [eyeRunning, load]);

      // 网页：开关自己拉一个独立 Edge，走调试端口。关掉进程就没了。
      const webRunning = Boolean(state && state.web && state.web.running);
      const toggleWeb = useCallback(async () => {
        const data = await post({ action: webRunning ? 'web-stop' : 'web-start' });
        if (data && data.ok) load();
        else if (data && data.error) setError('浏览器没起来：' + data.error);
      }, [webRunning, post, load]);

      const homeRef = useRef(null);
      const saveHome = useCallback(async () => {
        const url = homeRef.current ? homeRef.current.value : '';
        const data = await post({ action: 'settings', webStartUrl: url });
        if (data && data.ok) load();
      }, [post, load]);

      const warmMic = Boolean(state && state.settings && state.settings.warmMic);
      const toggleWarm = useCallback(async () => {
        const data = await post({ action: 'settings', warmMic: !warmMic });
        if (data && data.ok) load();
      }, [warmMic, post, load]);

      const devices = (state && state.devices) || { inputs: [], outputs: [] };      const deviceSelect = (list, value, onChange) => h('select', {
        value: value === null || value === undefined ? '' : String(value),
        disabled: busy,
        onChange: (ev) => onChange(ev.target.value === '' ? null : Number(ev.target.value)),
        style: { ...btn, padding: '5px 8px', maxWidth: 220 },
      },
      h('option', { value: '' }, '系统默认'),
      list.map((d) => h('option', { key: d.index, value: String(d.index) }, d.name + ' #' + d.index)));

      const inputSelect = deviceSelect(devices.inputs, settings.inputDevice,
        (v) => post({ action: 'settings', inputDevice: v }));
      const outputSelect = deviceSelect(devices.outputs, settings.outputDevice,
        (v) => post({ action: 'settings', outputDevice: v }));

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
          '眼、耳、鼻、舌、身、意。能按的只有耳识；其余如实标，不假装有。'),
        error ? h('div', { style: { ...muted, color: '#d9534f', marginBottom: 10 } }, '出错了：' + error) : null,

        h(Card, {
          title: '眼识', status: eyeRunning ? '正在看' : '待命', tone: eyeRunning ? 'on' : undefined,
          desc: '只读屏幕：本地 OCR 读字、像素采样读数、帧差找变化。平时不抓屏；开了才动，到点自己停。',
        },
          h('div', { style: rowStyle },
            h('span', { style: labelStyle }, '时长'),
            h('select', {
              value: String(eyeSeconds),
              disabled: busy || eyeRunning,
              onChange: (ev) => setEyeSeconds(Number(ev.target.value)),
              style: { ...btn, padding: '5px 8px' },
            }, [15, 30, 60, 120, 300].map((s) => h('option', { key: s, value: String(s) }, s + ' 秒'))),
            h('button', { style: btn, disabled: busy, onClick: toggleEye }, eyeRunning ? '停止' : '开始看'),
            h('span', { style: muted },
              eyeRunning
                ? '看 ' + state.eye.source + '，已变 ' + state.eye.changes + ' 次，还剩 ' + state.eye.remaining + ' 秒'
                : '默认不抓屏；自动停兜底，忘了关也不会一直跑')),
          h('div', { style: rowStyle },
            h('span', { style: labelStyle }, '网页'),
            h('button', { style: btn, disabled: busy, onClick: toggleWeb }, webRunning ? '关闭浏览器' : '打开浏览器'),
            h('span', { style: muted }, webRunning ? (state.web.title || '已打开') : '独立 Edge，不碰你日常那个')),
          h('div', { style: rowStyle },
            h('span', { style: labelStyle }, '主页'),
            h('input', {
              ref: homeRef,
              type: 'text',
              placeholder: 'https://www.bilibili.com',
              defaultValue: (state && state.settings && state.settings.webStartUrl) || '',
              style: { ...btn, padding: '5px 8px', flex: 1, minWidth: 180, textAlign: 'left' },
            }),
            h('button', { style: btn, disabled: busy, onClick: saveHome }, '保存主页')),
          h('div', { style: { ...muted, marginTop: 2 } },
            '默认不抓屏、不开浏览器。面板开的是整个屏幕；要盯某个窗口就说「盯着 XX 窗口」。')),

        h(Card, {
          title: '声音', status: '可用', tone: 'on',
          desc: '系统 SAPI 中文女声，本地朗读、不联网。V1 会换成 Kokoro / edge-tts，音色更像人。',
        },
        h('div', { style: rowStyle },
          h('span', { style: labelStyle }, '引擎'), engineSelect),
        h('div', { style: rowStyle },
          h('span', { style: labelStyle }, '音色'), voiceSelect,
          h('button', { style: btn, disabled: busy, onClick: preview }, '试听'),
          h('button', { style: btn, disabled: busy, onClick: stopSpeaking }, '停止')),
        h(Slider, {
          label: '语速', min: -10, max: 10, step: 1, value: settings.rate,
          onCommit: (v) => post({ action: 'settings', rate: v }),
        }),
        h(Slider, {
          label: '音量', min: 0, max: 100, step: 5, value: settings.volume ?? 100,
          onCommit: (v) => post({ action: 'settings', volume: v }),
        }),
        h(Slider, {
          label: '音调', min: -50, max: 50, step: 5, value: settings.pitch ?? 0,
          unit: '%',
          onCommit: (v) => post({ action: 'settings', pitch: v }),
        }),
        h('div', { style: rowStyle },
          h('span', { style: labelStyle }, '播放设备'), outputSelect)),

        h(Card, {
          title: '耳识', status: monitoring ? '正在测试' : '可用', tone: 'on',
          desc: '本地 SenseVoice（离线）。默认不占麦克风——只在听的那一刻开，听完就关。',
        },
          h('div', { style: rowStyle },
            h('span', { style: labelStyle }, '常驻麦'),
            h('button', { style: btn, disabled: busy, onClick: toggleWarm }, warmMic ? '已常驻' : '不常驻'),
            h('span', { style: muted }, warmMic
              ? '一直占着麦克风，右下角会有图标，但开口头几个字不会丢'
              : '不占麦克风、没有图标；开口的前半秒可能被吃掉')),
        h('div', { style: rowStyle },
          h('span', { style: labelStyle }, '输入设备'), inputSelect),
        h('div', { style: rowStyle },
          h('button', { style: btn, disabled: busy, onClick: toggleMonitor }, monitoring ? '停止测试' : '测试麦克风'),
          h('span', { style: muted }, monitoring ? '耳机里应该能听到自己的声音' : '听自己说话，边调增益')),
        h(Slider, {
          label: '增益', min: 0.2, max: 5, step: 0.1, value: settings.monitorGain ?? 1,
          unit: '×', format: (v) => v.toFixed(1),
          onCommit: (v) => post({ action: 'settings', monitorGain: v }),
        }),
        h(Slider, {
          label: '降噪门限', min: 0, max: 0.05, step: 0.005, value: settings.monitorGate ?? 0,
          unit: '%', format: (v) => String(Math.round(v * 100)),
          onCommit: (v) => post({ action: 'settings', monitorGate: v }),
        }),
        h(Slider, {
          label: '静音判定', min: 300, max: 2000, step: 100, value: settings.silenceMs ?? 800,
          unit: ' ms',
          onCommit: (v) => post({ action: 'settings', silenceMs: v }),
        }),
        h(Slider, {
          label: '最长聆听', min: 2, max: 30, step: 1, value: settings.listenSeconds ?? 8,
          unit: ' 秒',
          onCommit: (v) => post({ action: 'settings', listenSeconds: v }),
        }),
        h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, marginTop: 8 } },
          h('input', {
            type: 'checkbox', checked: settings.gain !== false, disabled: busy,
            onChange: (ev) => post({ action: 'settings', gain: ev.target.checked }),
          }),
          '识别前自动补增益（麦克风声音小时）'),
        h('div', { style: rowStyle },
          h('button', { style: btn, disabled: busy || listening, onClick: listen },
            listening ? '在听……' : '听一次'),
          heard ? h('span', { style: muted }, heard) : null)),

        h(Card, {
          title: '鼻识', status: '没有', tone: 'off',
          desc: '没有嗅觉传感器。这道题不是软件能绕过去的——真要闻，得买硬件。',
        }),

        h(Card, {
          title: '舌识', status: '没有', tone: 'off',
          desc: '同上。味觉和嗅觉都停在硬件这一层，先记着，不装作有。',
        }),

        h(Card, {
          title: '身识', status: '未实现', tone: 'off',
          desc: '不是硬件，是闭环：动作做完自己核对结果、不对就纠正。现在的手脚只有游戏插件，通用的还没有。',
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
