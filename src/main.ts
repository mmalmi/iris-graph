import { mount } from "svelte";
import { installChunkRecovery } from "@iris/svelte-ui/chunkRecovery";
import App from "./App.svelte";
import { registerHashtreeIndexLoader } from "./utils/liveNostr";
import "./index.css";

installChunkRecovery();
registerHashtreeIndexLoader(() => import("./utils/hashtreeIndexSource"));

mount(App, {
  target: document.getElementById("root")!,
});
