import { Renderer } from "@freelensapp/extensions";
import {
  withDetailsErrorBoundary,
  withMenuItemErrorBoundary,
  withPageErrorBoundary,
} from "./components/error-boundary";

// Every page, details panel and menu item renders inside an error boundary, so that an error it throws stays in its
// place. Each registration field is mapped through its wrapper, so an entry added to it is wrapped too.
export default class AksRenderer extends Renderer.LensExtension {
  clusterPages: Renderer.LensExtension["clusterPages"] = [].map((registration) =>
    withPageErrorBoundary(this, registration),
  );

  kubeObjectDetailItems: Renderer.LensExtension["kubeObjectDetailItems"] = [].map((registration) =>
    withDetailsErrorBoundary(this, registration),
  );

  kubeObjectMenuItems: Renderer.LensExtension["kubeObjectMenuItems"] = [].map((registration) =>
    withMenuItemErrorBoundary(this, registration),
  );
}
