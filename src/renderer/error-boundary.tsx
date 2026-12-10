import { Common } from "@freelensapp/extensions";
import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  title: string;
  children: ReactNode;
}

interface State {
  error?: Error;
}

/** Keeps a render error in the extension's view from breaking the host UI around it. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = {};

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    Common.logger.error(`[AKS-CONNECTOR]: ${this.props.title} failed to render: ${error.message}`, info.componentStack);
  }

  render(): ReactNode {
    if (this.state.error === undefined) return this.props.children;
    return (
      <div role="alert">
        <strong>{this.props.title} failed to load.</strong> {this.state.error.message}
      </div>
    );
  }
}
