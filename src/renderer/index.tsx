import { Common, Renderer } from "@freelensapp/extensions";
import { type AksStatus, IPC } from "../common/ipc";
import { AksStore } from "../common/store";
import { AzureSettingsView } from "./azure-settings";
import { catalogColumns } from "./catalog-columns";
import { type AksClient, createClient } from "./client";
import { registerContextMenu } from "./context-menu";
import { ErrorBoundary } from "./error-boundary";
import { isRootFrame } from "./frame";
import { createProblemNotifier, createSignInNotifier } from "./notify";
import { PreferencesView } from "./preferences";

class AksIpc extends Renderer.Ipc {}

export default class AksRenderer extends Renderer.LensExtension {
  private disposers: Array<() => void> = [];

  async onActivate(): Promise<void> {
    const store = AksStore.getInstanceOrCreate<AksStore>();
    store.loadExtension(this);
    const client: AksClient = createClient(AksIpc.createInstance(this));

    this.appPreferenceTabs = [{ title: "Azure AKS", id: "azure-aks" }];
    this.appPreferences = [
      {
        title: "Azure AKS",
        id: "azure-aks",
        showInPreferencesTab: "azure-aks",
        components: {
          Hint: () => <span>Sign in with Entra ID to list AKS clusters in the catalog.</span>,
          Input: () => (
            <ErrorBoundary title="Azure AKS preferences">
              <PreferencesView client={client} store={store} />
            </ErrorBoundary>
          ),
        },
      },
    ];
    this.entitySettings = [
      {
        apiVersions: ["entity.k8slens.dev/v1alpha1"],
        kind: "KubernetesCluster",
        source: "azure-aks",
        title: "Azure",
        components: {
          View: ({ entity }) => (
            <ErrorBoundary title="Azure settings">
              <AzureSettingsView entity={entity} client={client} store={store} />
            </ErrorBoundary>
          ),
        },
      },
    ];
    this.additionalCategoryColumns = catalogColumns(store);

    // The host activates the extension in every cluster frame too; the menu and notifications belong to the root
    // frame only, or each open cluster would repeat them.
    if (!isRootFrame()) return;

    const signIn = createSignInNotifier((message) => Renderer.Component.Notifications.info(message));
    const problems = createProblemNotifier((message) => Renderer.Component.Notifications.error(message));
    let broadcast = false;
    const onStatus = (status: AksStatus): void => {
      signIn(status);
      problems(status);
    };
    this.disposers.push(
      client.listen(IPC.statusChanged, (status) => {
        broadcast = true;
        onStatus(status as AksStatus);
      }),
    );
    // Main may have broadcast a failed helper before this listener was added: the current status covers it. A
    // broadcast that landed first is newer than this answer.
    void client.invoke<AksStatus | undefined>(IPC.status).then((result) => {
      if (result.ok && result.value !== undefined && !broadcast) onStatus(result.value);
    });

    this.disposers.push(
      registerContextMenu({
        navigate: (path) => Renderer.Navigation.navigate(path),
        resetAdmin: async (key) => {
          const result = await client.invoke<string>(IPC.resetAdmin, key);
          if (result.ok) Renderer.Component.Notifications.ok(result.value);
          else Renderer.Component.Notifications.error(result.error);
        },
      }),
    );
  }

  onDeactivate(): void {
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose();
      } catch (error) {
        Common.logger.warn(
          `[AKS-CONNECTOR]: dispose failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}
