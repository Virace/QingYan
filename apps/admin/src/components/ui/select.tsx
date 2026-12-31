import * as SelectPrimitive from "@radix-ui/react-select";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "@/lib/utils";

// 为“全部”等空值选项编码，避免与 Radix 的未选择状态冲突。
const encodeValue = (value: string | number) => `option:${value}`;

type SelectProps = Omit<
	ComponentProps<typeof SelectPrimitive.Trigger>,
	"value" | "defaultValue" | "children"
> & {
	value?: string | number;
	defaultValue?: string | number;
	onValueChange?: (value: string) => void;
	children: ReactNode;
};

export function Select({
	value,
	defaultValue,
	onValueChange,
	disabled,
	className,
	children,
	...props
}: SelectProps) {
	return (
		<SelectPrimitive.Root
			value={value === undefined ? undefined : encodeValue(value)}
			defaultValue={
				defaultValue === undefined ? undefined : encodeValue(defaultValue)
			}
			onValueChange={(nextValue) => onValueChange?.(nextValue.slice(7))}
			disabled={disabled}
		>
			<SelectPrimitive.Trigger
				className={cn(
					"admin-select-trigger border-input bg-background focus-visible:ring-ring flex h-9 w-full min-w-0 items-center justify-between gap-3 rounded-md border px-3 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 [&>span:first-child]:truncate",
					className,
				)}
				{...props}
			>
				<SelectPrimitive.Value />
				<SelectPrimitive.Icon asChild>
					<ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" />
				</SelectPrimitive.Icon>
			</SelectPrimitive.Trigger>
			<SelectPrimitive.Portal>
				<SelectPrimitive.Content
					position="popper"
					sideOffset={4}
					collisionPadding={8}
					className="admin-select-content max-h-[min(20rem,var(--radix-select-content-available-height))] min-w-[var(--radix-select-trigger-width)] max-w-[calc(100vw-1rem)] overflow-hidden rounded-md border bg-popover text-popover-foreground shadow-sm"
				>
					<SelectPrimitive.Viewport
						className="p-1"
						style={{ scrollbarWidth: "thin" }}
					>
						<SelectPrimitive.Group>{children}</SelectPrimitive.Group>
					</SelectPrimitive.Viewport>
				</SelectPrimitive.Content>
			</SelectPrimitive.Portal>
		</SelectPrimitive.Root>
	);
}

export function SelectItem({
	value,
	children,
	className,
	...props
}: Omit<ComponentProps<typeof SelectPrimitive.Item>, "value"> & {
	value: string | number;
}) {
	return (
		<SelectPrimitive.Item
			value={encodeValue(value)}
			className={cn(
				"relative flex min-h-9 cursor-default select-none items-center rounded-sm py-2 pr-9 pl-3 text-sm outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground",
				className,
			)}
			{...props}
		>
			<SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
			<SelectPrimitive.ItemIndicator className="absolute right-3 flex items-center">
				<CheckIcon className="size-4" />
			</SelectPrimitive.ItemIndicator>
		</SelectPrimitive.Item>
	);
}
