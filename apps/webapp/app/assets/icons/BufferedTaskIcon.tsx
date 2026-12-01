/** A buffered task: separate items collected into one tray, which runs once with all of them. */
export function BufferedTaskIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect x="4" y="2" width="4" height="4" rx="1" fill="currentColor" />
      <rect x="10" y="5" width="4" height="4" rx="1" fill="currentColor" />
      <rect x="16" y="2" width="4" height="4" rx="1" fill="currentColor" />
      <path
        d="M3 12V19C3 20.1046 3.89543 21 5 21H19C20.1046 21 21 20.1046 21 19V12"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <rect x="7" y="14" width="10" height="3" rx="1" fill="currentColor" />
    </svg>
  );
}
