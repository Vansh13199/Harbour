import { createServer } from "node:http";
import { app, initialize } from "./index";
await initialize();
createServer(app).listen(4000, localHost(), () =>
  console.log("Harbor API ready"),
);
function localHost() {
  return process.env.MODE === "local" && process.env.CONTAINER !== "true"
    ? "127.0.0.1"
    : "0.0.0.0";
}
