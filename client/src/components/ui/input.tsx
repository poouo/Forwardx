import * as React from "react"
import { cn } from "@/lib/utils"

const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(({ className, type, ...props }, ref) => {
  return <input data-theme-part="input" type={type} className={cn("pearl-field flex h-10 min-w-0 w-full rounded-md border border-input bg-background px-3 py-2 text-sm file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50", className)} ref={ref} {...props} />
})
Input.displayName = "Input"

function InputWithUnit({ unit, className, ...props }: React.ComponentPropsWithoutRef<typeof Input> & { unit: string }) {
  const unitId = React.useId()
  const describedBy = [props["aria-describedby"], unitId].filter(Boolean).join(" ")
  return (
    <div className="relative min-w-0">
      <Input {...props} aria-describedby={describedBy} className={cn("pr-14 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none", className)} />
      <span id={unitId} className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-muted-foreground">{unit}</span>
    </div>
  )
}

export { Input, InputWithUnit }
