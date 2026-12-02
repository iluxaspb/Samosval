// Плагин OpenCode V2: аренда файлов между чатами.
//
// Здесь только регистрация хуков. Вся логика — в lease.js, чтобы её можно
// было проверять обычным node --test без запуска OpenCode.
import { Plugin } from "@opencode/plugin"
import { createLeaseGuard } from "./lease.js"

export default Plugin.define({
  id: "samosval.team-lease",
  async setup(ctx) {
    // Каталог сессии нужен, чтобы достроить относительные пути из разрешений.
    const fallbackDirectory = ctx.location?.directory
    const guard = createLeaseGuard({
      getSession: async (sessionID) => {
        const info = await ctx.session.get({ sessionID })
        return {
          title: info?.title,
          directory: info?.directory ?? fallbackDirectory,
        }
      },
    })

    // Перед правкой: если файл держит другой живой чат — отказ с объяснением.
    await ctx.permission.hook("evaluate", (event) => guard.evaluate(event))

    // После правки: продлить аренду, чтобы другие чаты видели занятость.
    await ctx.tool.hook("execute.after", (event) => guard.afterTool(event))

    console.info("[team-lease] плагин аренды файлов загружен")
  },
})
