/**
 * dsh-skydive-voice · Client half.
 *
 * VoiceMicButton — inside `conversation.input.left` of a voice-preset session.
 * A single icon-only switch: microphone = listening, microphone with a slash =
 * paused (iPhone mute style). It is rendered ONLY in voice-preset sessions; no
 * global pill exists in other conversations.
 *
 * Toggles the sticky `paused` state on the Host and polls
 * /api/voice-mode/ui-state (auth: required, same-origin browser Peer).
 */

window.__ModuleLoader__.load({
  id: 'dsh-skydive-voice',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const T = {
      border: 'var(--dsw-alias-border-l2)',
      text: 'var(--dsw-alias-label-primary)',
      secondary: 'var(--dsw-alias-label-secondary)',
      brand: 'var(--dsw-alias-brand-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
    }

    function useVoiceState() {
      const [st, setSt] = useState(null)
      const alive = useRef(true)
      const refresh = useCallback(async () => {
        try {
          const r = await fetch('/api/voice-mode/ui-state', {
            credentials: 'same-origin',
            cache: 'no-store',
          })
          if (!r.ok) return
          const j = await r.json()
          if (alive.current) setSt(j)
        } catch {
          /* host restarting / offline */
        }
      }, [])
      useEffect(() => {
        alive.current = true
        refresh()
        const timer = setInterval(refresh, 1250)
        return () => {
          alive.current = false
          clearInterval(timer)
        }
      }, [refresh])
      return [st, refresh]
    }

    async function sendAction(body) {
      try {
        await fetch('/api/voice-mode/ui-action', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      } catch {
        /* ignore */
      }
    }

    /** Per-session button in the composer's left tool row (voice sessions only). */
    const ICON_MIC = [
      ['rect', { x: 9, y: 2, width: 6, height: 12, rx: 3 }],
      ['path', { d: 'M5 10v1a7 7 0 0 0 14 0v-1' }],
      ['path', { d: 'M12 18v3' }],
      ['path', { d: 'M8.5 21.5h7' }],
    ]
    const ICON_MIC_OFF = [
      ['path', { d: 'M12 19v3' }],
      ['path', { d: 'M8.5 21.5h7' }],
      ['path', { d: 'M2 2l20 20' }],
      ['path', { d: 'M18.89 13.23A7.12 7.12 0 0 0 19 12v-2' }],
      ['path', { d: 'M5 10v2a7 7 0 0 0 12 5' }],
      ['path', { d: 'M15 9.34V5a3 3 0 0 0-5.68-1.33' }],
      ['path', { d: 'M9 9v3a3 3 0 0 0 5.12 2.12' }],
    ]

    /**
     * Icon-only control in the voice session's composer tool row (the iPhone
     * mute-style switch): microphone = listening, microphone with a slash =
     * paused. No text bubble, and it is NOT shown in other conversations.
     */
    function VoiceMicButton(props) {
      const sessionId = props.sessionId
      const [st, refresh] = useVoiceState()
      const [busy, setBusy] = useState(false)

      if (!st || !Array.isArray(st.voiceSessions) || !st.voiceSessions.includes(sessionId)) return null

      const paused = !!st.paused
      const isTarget = st.targetSessionId === sessionId
      const action = paused ? 'resume' : isTarget ? 'pause' : 'select'

      const label = paused
        ? '收音已暂停，点击恢复'
        : isTarget
          ? '正在收音，点击暂停'
          : '不在收音，点击把这个语音会话设为麦克风目标'

      const onClick = async () => {
        if (busy) return
        setBusy(true)
        try {
          await sendAction({ action, sessionId })
          await refresh()
        } finally {
          setBusy(false)
        }
      }

      const icon = h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: 16,
          height: 16,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          style: { display: 'block', pointerEvents: 'none' },
        },
        (paused ? ICON_MIC_OFF : ICON_MIC).map((p, i) =>
          h(p[0], Object.assign({ key: i }, p[1])),
        ),
      )

      return h(
        'button',
        {
          type: 'button',
          onClick,
          disabled: busy,
          title: paused
            ? '恢复收音'
            : isTarget
              ? '暂停收音（不会取消正在跑的回合）'
              : '把麦克风切换到这个语音会话',
          'aria-label': label,
          'aria-pressed': isTarget && !paused,
          'data-skydive-voice': paused ? 'paused' : isTarget ? 'listening' : 'inactive',
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 26,
            height: 26,
            padding: 0,
            borderRadius: 13,
            border: '1px solid ' + (paused ? 'transparent' : 'transparent'),
            background: 'transparent',
            color: paused ? T.warn : isTarget ? T.brand : T.secondary,
            cursor: busy ? 'default' : 'pointer',
            opacity: busy ? 0.6 : 1,
            flex: 'none',
          },
        },
        icon,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.left', () =>
          ctx.slots.register(
            { name: 'conversation.input.left', id: 'skydive-voice-mic', order: 60 },
            VoiceMicButton,
          ),
        )
      },
    }
  },
})
