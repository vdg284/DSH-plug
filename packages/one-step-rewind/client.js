/**
 * Client half of one-step rewind.
 *
 * This module renders nothing. It exists for one job the Host cannot do: the
 * Host can archive the source Session, but only the browser can change which
 * Session the window shows. Archiving the open Session clears the conversation
 * view (`navigation.ts` calls `clearMain()`), so the window must already be
 * showing the rewind's child Session before the archive lands.
 *
 * The Host command returns the child identity; this listener acts on it. No
 * slot is registered, so no render can fail and no slot cell can be retired —
 * the failure mode that made an earlier button implementation disappear.
 */

/** Marker the Host puts in the command text so this listener can find the child. */
const CHILD_MARKER = 'rewind-child:'

window.__ModuleLoader__.load({
  id: '@local/one-step-rewind',
  factory(require) {
    return {
      inject: ['uiWorkspace'],
      apply(ctx) {
        /**
         * Read a rewind child identity out of one command result.
         * @param {object} result - the Host command result.
         * @returns {string|undefined} the child Session id, when this was a rewind.
         */
        function childOf(result) {
          if (result === undefined || result === null) return undefined
          if (result.kind !== 'success') return undefined
          const text = typeof result.text === 'string' ? result.text : ''
          const at = text.indexOf(CHILD_MARKER)
          if (at === -1) return undefined
          const value = text.slice(at + CHILD_MARKER.length).split(/\s/)[0]
          return value.length > 0 ? value : undefined
        }

        ctx.effect(() => ctx.on('command/executed', (_sessionId, name, result) => {
          if (name !== 'rewind') return
          const childId = childOf(result)
          if (childId === undefined) return
          // Select the child before the Host archives the source, so the window
          // keeps a live conversation instead of falling back to blank.
          try {
            ctx.uiWorkspace.openSession(childId)
          } catch {
            // A refused navigation leaves the current view untouched; the user
            // can still open the child from the sidebar.
          }
        }), 'one-step-rewind follow child')
      },
    }
  },
})
