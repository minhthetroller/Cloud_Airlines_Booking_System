"use client"

import { useState } from "react"
import { format } from "date-fns"
import { CalendarIcon } from "lucide-react"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Calendar } from "@/components/ui/calendar"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

interface EnhancedDatePickerProps {
  selected?: Date
  onSelect: (date: Date | undefined) => void
  disabled?: (date: Date) => boolean
  // Range of the year dropdown, by default the last 100 years up to the current one
  fromYear?: number
  toYear?: number
}

export function EnhancedDatePicker({ selected, onSelect, disabled, fromYear, toYear }: EnhancedDatePickerProps) {
  const currentYear = new Date().getFullYear()
  const firstYear = fromYear ?? currentYear - 99
  const lastYear = toYear ?? currentYear

  // Month shown when the calendar opens: the selected date, otherwise today within the year range
  const initialView = () => {
    const date = selected ?? new Date()
    return { month: date.getMonth(), year: Math.min(Math.max(date.getFullYear(), firstYear), lastYear) }
  }

  const [isOpen, setIsOpen] = useState(false)
  const [month, setMonth] = useState<number>(() => initialView().month)
  const [year, setYear] = useState<number>(() => initialView().year)

  // Generate years
  const years = Array.from({ length: lastYear - firstYear + 1 }, (_, i) => firstYear + i)

  // The same picker is reused for different values (e.g. one per passenger), so the calendar
  // goes back to the current value every time it is opened
  const handleOpenChange = (open: boolean) => {
    if (open) {
      const view = initialView()
      setMonth(view.month)
      setYear(view.year)
    }
    setIsOpen(open)
  }

  // Generate months
  const months = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ]

  const handleSelect = (date: Date | undefined) => {
    onSelect(date)
    setIsOpen(false)
  }

  const handleMonthChange = (value: string) => {
    setMonth(Number.parseInt(value))
  }

  const handleYearChange = (value: string) => {
    setYear(Number.parseInt(value))
  }

  return (
    <Popover open={isOpen} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          variant={"outline"}
          className={cn(
            "w-full justify-start text-left font-normal border-gray-300",
            !selected && "text-muted-foreground",
          )}
        >
          <CalendarIcon className="mr-2 h-4 w-4" />
          {selected ? format(selected, "dd/MM/yyyy") : <span>Pick a date</span>}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-full min-w-[var(--radix-popover-trigger-width)] max-w-[var(--radix-popover-trigger-width)] p-0" align="start">
        <div className="flex gap-2 p-3 border-b">
          <Select value={month.toString()} onValueChange={handleMonthChange}>
            <SelectTrigger className="w-[110px]">
              <SelectValue placeholder="Month" />
            </SelectTrigger>
            <SelectContent position="popper" className="max-h-[200px] overflow-y-auto">
              {months.map((month, index) => (
                <SelectItem key={month} value={index.toString()}>
                  {month}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select value={year.toString()} onValueChange={handleYearChange}>
            <SelectTrigger className="w-[90px]">
              <SelectValue placeholder="Year" />
            </SelectTrigger>
            <SelectContent position="popper" className="max-h-[200px] overflow-y-auto">
              {years.map((year) => (
                <SelectItem key={year} value={year.toString()}>
                  {year}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Calendar
          mode="single"
          selected={selected}
          onSelect={handleSelect}
          month={new Date(year, month)}
          onMonthChange={(date) => {
            setMonth(date.getMonth())
            setYear(date.getFullYear())
          }}
          disabled={disabled}
          initialFocus
          className="rounded-md border"
        />
      </PopoverContent>
    </Popover>
  )
}
