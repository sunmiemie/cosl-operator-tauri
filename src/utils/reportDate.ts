// 报告的日期字段只记录操作端的日历日期，不能按 UTC 截取时间戳。
export function localReportDate(): string {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}
