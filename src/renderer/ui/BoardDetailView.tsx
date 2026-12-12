import type { BoardDetailModel } from './boardDetailModel'
import type { PanelSide } from './panelSide'

// Markup of the 10x board detail panel (tenx-board US-003). Kept apart from `BoardDetail` (which
// subscribes to the state feed) so it renders without `window` (unit tests, react-dom/server).

/** The board detail markup for `model` (pure: unit-rendered with `react-dom/server`). */
export function BoardDetailView({
  model,
  onClose,
  compact = false,
  side = 'right'
}: {
  model: BoardDetailModel
  onClose: () => void
  compact?: boolean
  side?: PanelSide
}): React.JSX.Element {
  return (
    <aside
      className={[
        'detail-panel',
        'detail-board',
        `detail-panel-${side}`,
        ...(compact ? ['detail-panel-compact'] : [])
      ].join(' ')}
      aria-label="10x board details"
      data-testid="board-detail"
    >
      <header className="detail-header">
        <h2 className="detail-project">10x board</h2>
        <button
          type="button"
          className="detail-close"
          aria-label="Close details"
          title="Close (Esc)"
          onClick={onClose}
        >
          ×
        </button>
      </header>
      {model.projects.map((p) => (
        <section
          key={p.key}
          className="board-detail-project"
          data-project-key={p.key}
          data-status={p.unknown ? 'unknown' : 'ok'}
        >
          <h3 className="board-detail-heading" data-field="heading">
            {p.heading}
          </h3>
          {p.unknown && (
            <p className="detail-empty" data-field="unknown">
              Status unknown: the project&apos;s 10x state could not be read.
            </p>
          )}
          {p.paused !== undefined && (
            <p className="board-detail-paused" data-field="paused">
              {p.paused}
            </p>
          )}
          <dl className="detail-fields">
            <dt>Active story</dt>
            <dd data-field="story">{p.story}</dd>
          </dl>
          {p.stories === undefined ? (
            <p className="detail-empty" data-field="unavailable">
              Story board unavailable.
            </p>
          ) : p.stories.length === 0 ? (
            <p className="detail-empty" data-field="no-stories">
              No stories yet.
            </p>
          ) : (
            <table className="board-detail-stories" data-field="stories">
              <thead>
                <tr>
                  <th scope="col">Story</th>
                  <th scope="col">Title</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {p.stories.map((s) => (
                  <tr
                    key={s.key}
                    className={s.active ? 'board-story-active' : undefined}
                    aria-current={s.active ? 'true' : undefined}
                    data-story-id={s.id}
                    data-active={s.active ? 'true' : undefined}
                  >
                    <td className="board-story-id">
                      {s.active && (
                        <span className="board-story-marker" aria-hidden="true">
                          ▶{' '}
                        </span>
                      )}
                      {s.id}
                    </td>
                    <td className="board-story-title">{s.title}</td>
                    <td className="board-story-status">{s.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      ))}
      {model.more !== undefined && (
        <p className="detail-empty" data-field="more">
          +{model.more} more {model.more === 1 ? 'project' : 'projects'} not shown.
        </p>
      )}
    </aside>
  )
}
