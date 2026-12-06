import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from './Button';
import { ProblemState } from './ProblemState';

interface Props {
  children: ReactNode;
  /** What failed, for the message: "This panel", "Overview". */
  what?: string;
  compact?: boolean;
  /** Changing this value resets the boundary (e.g. the route path). */
  resetKey?: unknown;
}

interface State {
  error: Error | null;
  resetKey: unknown;
}

/** Contains a render failure to its own region; the rest of the dashboard keeps working. */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null, resetKey: this.props.resetKey };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey !== state.resetKey ? { resetKey: props.resetKey, error: null } : null;
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[${this.props.what ?? 'panel'}] render failed`, error, info.componentStack);
  }

  private readonly retry = () => {
    this.setState({ error: null });
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    const summaryText = error.message.trim() || 'Unknown display error';
    const stackLines = error.stack ? error.stack.split('\n').slice(0, 6).join('\n') : '';
    return (
      <ProblemState
        compact={this.props.compact}
        message={`${this.props.what ?? 'This panel'} couldn’t be displayed`}
        cause="An unexpected display error occurred in this section. Other panels are unaffected."
        fix="Try again, or reload the page if it keeps happening."
        onRetry={this.retry}
        footnote={
          <div className="state__error-extra">
            <Button
              variant="ghost"
              size={this.props.compact ? 'sm' : 'md'}
              onClick={() => { window.location.reload(); }}
            >
              Reload page
            </Button>
            <details className="state__tech">
              <summary>Technical details</summary>
              <div className="state__tech-body">
                <code>{summaryText}</code>
                {stackLines ? <pre className="state__tech-stack">{stackLines}</pre> : null}
              </div>
            </details>
          </div>
        }
      />
    );
  }
}
