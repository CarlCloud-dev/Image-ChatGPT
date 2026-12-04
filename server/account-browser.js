"use strict";

const path = require("path");
const { ChatGPTDriver } = require("../electron/chatgptDriver");
const { GeminiDriver } = require("../electron/geminiDriver");

async function waitForBrowserExit(child, timeoutMs = 5000) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  await new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      if (error) reject(error); else resolve();
    };
    const onExit = () => finish();
    const timer = setTimeout(() => finish(new Error("浏览器进程尚未退出，请稍后重试")), timeoutMs);
    child.once("exit", onExit);
    if (child.exitCode !== null || child.signalCode) finish();
  });
}

function createAccountDriverFactory(basePaths, store) {
  let launches = Promise.resolve();
  return (model, account) => {
    const dataRoot = account.id === "default" ? basePaths.dataRoot : store.directory(model, account.id);
    const paths = { ...basePaths, dataRoot, configDir: path.join(dataRoot, "config"),
      stateJson: path.join(dataRoot, "config", model === "gemini" ? "gemini_state.json" : "chat_state.json"),
      profileDir: path.join(dataRoot, "browser_profile"),
      outputDir: model === "gemini" ? path.join(basePaths.outputDir, "Gemini") : basePaths.outputDir };
    const driver = model === "gemini" ? new GeminiDriver(paths) : new ChatGPTDriver(paths);
    driver.browserEngine = "chrome";
    const init = driver._init.bind(driver);
    driver._init = () => {
      // Reserve CDP ports sequentially across accounts and providers. Browser
      // startup is brief; subsequent task execution remains concurrent.
      const generation = driver.workerGeneration;
      const launch = launches.then(() => {
        if (generation !== driver.workerGeneration) throw new Error("浏览器启动已取消");
        return init({ headless: false }).then(() => { driver.browserStartedAt = Date.now(); });
      });
      launches = launch.catch(() => {});
      return launch;
    };
    const close = driver.close.bind(driver);
    driver.close = async () => {
      const child = driver.browserProcess;
      await close();
      await waitForBrowserExit(child);
    };
    driver.ensureAuthenticatedPageWindowControls = async () => false;
    driver.setupPageWindowControls = async () => {};
    driver.installPageWindowControls = async () => false;
    driver.isolatedWorkersUseNewPages = true;
    driver.uploadCoordinator.block = () => {};
    return driver;
  };
}

module.exports = { createAccountDriverFactory, waitForBrowserExit };
